// S6-10c (Q-53 (a), Q-19 (a), erd.md decision 49): every running campaign of an account moves to
// auto_paused(channel_down) when the account is removed, its session is qr_required / taken_over /
// blocked, or a campaign message on it ends failed not_connected / channel_removed; every running
// campaign of a suspended tenant moves to auto_paused(tenant_suspended). Once (row lock + CAS), never
// resumed automatically, scheduled campaigns untouched (a due one starts then pauses before any
// send). Prompt path: the pub/sub handlers; durable path: the feed tick. The listener and the
// account's desired_state are never touched (invariant 4).
import type { SessionState } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { tenantSuspendedSubscription } from '../../src/modules/auth/tenant-suspension.consumer.js';
import {
  createCampaignDispatchHandlers,
  FEED_TICK_MS,
} from '../../src/modules/campaign/campaign-dispatch.job.js';
import { evaluateCampaignOfMessage } from '../../src/modules/campaign/campaign-outcome.repository.js';
import { prepareCampaignSend } from '../../src/modules/campaign/campaign-send.repository.js';
import {
  channelDownSubscription,
  withCampaignTenantStop,
} from '../../src/modules/campaign/campaign-stop.consumer.js';
import { markSendFailed, type SendTarget } from '../../src/modules/chat/send/send-result.js';
import { withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { json } from '../support/session-http.js';
import { type Campaign, transitionWorld } from './campaign-transitions.fixture.js';

let w: Awaited<ReturnType<typeof transitionWorld>>;
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});
// Each case starts with no scheduled or running campaign of the main tenant, both accounts up.
beforeEach(async () => {
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
      pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running')`);
  await w.exec(`UPDATE campaign_recipients SET status = 'skipped', reason_code = 'campaign_cancelled',
      decided_at = now() WHERE status IN ('pending', 'queued') AND message_id IS NULL`);
  await w.exec(`UPDATE channel_accounts SET session_state = 'connected' WHERE id IN ($1, $2)`, [
    w.accA,
    w.accB,
  ]);
});

const LOCAL_DAY = new Date(Date.now() + 7 * 3_600_000 + 2 * 86_400_000).toISOString().slice(0, 10);
const at = (hm: string) => Date.parse(`${LOCAL_DAY}T${hm}:00+07:00`);
const NOW = at('10:00');
const NIGHT = at('21:00');

class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}
/** Runs campaign.dispatch v1 on the clock `now`; returns the delay asked for, else null. */
async function run(campaignId: string, tenantId = w.tenant, now = NOW): Promise<number | null> {
  const handler = createCampaignDispatchHandlers({ now: () => now })['campaign.dispatch']?.[1];
  try {
    await (handler as JobRunner).run(
      { campaignId },
      {
        tenantId,
        jobId: uuidv7(),
        inTenant: (fn) => withTenant(tenantId, fn),
        delay: async (ms) => {
          throw new Delayed(ms);
        },
        rateLimit: async () => {
          throw new Error('UNEXPECTED_RATE_LIMIT');
        },
      },
    );
  } catch (error) {
    if (error instanceof Delayed) return error.ms;
    throw error;
  }
  return null;
}

let dayN = 0;
/** A creation day of its own, so each case's filter matches only its own customers. */
const freshDay = () => {
  const d = new Date(Date.UTC(2014, 0, 1 + dayN++)).toISOString().slice(0, 10);
  return { at: `${d}T05:00:00Z`, filter: { createdFrom: d, createdTo: d } };
};
type Day = ReturnType<typeof freshDay>;

/** A customer of `day` with a user thread on account A. */
async function customer(day: Day): Promise<{ customer: string; conversation: string }> {
  const id = uuidv7();
  const conversation = uuidv7();
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, created_at,
        full_name)
      VALUES (${id}, ${w.tenant}, 'manual', ${day.at}::timestamptz, 'Khach ' || ${id})`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_id)
      VALUES (${conversation}, ${w.tenant}, ${w.A}, ${w.accA}, ${id}, 'user',
        ${`thr-${uuidv7()}`}, 'done', now(), now(), ${uuidv7()})`);
  });
  return { customer: id, conversation };
}

/** A running campaign on account A of `n` new customers, snapshotted at night (all pending). */
async function snapshotted(n: number): Promise<{ c: Campaign; customers: string[] }> {
  const day = freshDay();
  const customers: string[] = [];
  for (let i = 0; i < n; i++) customers.push((await customer(day)).customer);
  const c = await w.create('ma');
  await w.exec(
    `UPDATE campaigns SET status = 'scheduled', starts_at = now() - interval '1 minute',
       filter_snapshot = $2::jsonb, filter_version = 1, rules_snapshot = '{}'::jsonb,
       approved_by = $3, approved_at = now()
     WHERE id = $1`,
    [c.id, JSON.stringify(day.filter), w.actors.owner.userId],
  );
  expect(await run(c.id, w.tenant, NIGHT)).toBe(11 * 60 * 60_000);
  return { c, customers };
}

/** A new campaign of the main tenant forced to `status` (A by default, or B). */
async function forced(status: 'running' | 'scheduled', on: 'A' | 'B' = 'A'): Promise<string> {
  const c =
    on === 'A'
      ? await w.create('ma')
      : await w.create('owner', { branchId: w.B, channelAccountId: w.accB, segmentId: w.segB });
  await w.force(c.id, status);
  return c.id;
}

type Recipient = { id: string; customer: string; status: string; reason: string | null };
const recipients = (campaignId: string) =>
  w.rows<Recipient>(sql`SELECT id::text AS id, customer_id::text AS customer, status,
      reason_code AS reason FROM campaign_recipients WHERE campaign_id = ${campaignId}::uuid
    ORDER BY id`);

/** Every recipient of a new running campaign of `n` customers queued, each with its message. */
async function queuedWithMessages(n: number) {
  const { c } = await snapshotted(n);
  expect(await run(c.id)).toBe(FEED_TICK_MS);
  const targets: (SendTarget & { recipientId: string })[] = [];
  for (const r of await recipients(c.id)) {
    expect(r.status).toBe('queued');
    const made = await withTenant(w.tenant, (tx) =>
      prepareCampaignSend(tx, { recipientId: r.id, accountId: w.accA, now: NOW }),
    );
    if (made.kind !== 'send') throw new Error(`EXPECTED_SEND_${made.kind}`);
    const [conv] = await w.rows<{ conversation: string }>(sql`SELECT
        conversation_id::text AS conversation FROM campaign_recipients WHERE id = ${r.id}::uuid`);
    targets.push({
      recipientId: r.id,
      id: made.messageId,
      sentAt: made.sentAt,
      conversationId: conv!.conversation,
    });
  }
  return { c, targets };
}

const inTenant = <T extends Record<string, unknown>>(tenant: string, q: ReturnType<typeof sql>) =>
  withTenant(tenant, async (tx) => (await tx.execute<T>(q)).rows);
const campaignOf = async (id: string, tenant = w.tenant) =>
  (
    await inTenant<{ status: string; reason: string | null }>(
      tenant,
      sql`SELECT status, pause_reason AS reason FROM campaigns WHERE id = ${id}::uuid`,
    )
  )[0];
const pauses = (id: string, tenant = w.tenant) =>
  inTenant<{ from: string; reason: string | null; actor: string | null }>(
    tenant,
    sql`SELECT from_status AS "from", reason_code AS reason, actor_user_id::text AS actor
      FROM campaign_status_history
      WHERE campaign_id = ${id}::uuid AND to_status = 'auto_paused' ORDER BY created_at, id`,
  );
const stopAudits = (id: string, tenant = w.tenant) =>
  inTenant<{ actor: string; after: unknown }>(
    tenant,
    sql`SELECT actor_kind AS actor, after FROM audit_logs
      WHERE object_id = ${id}::uuid AND action = 'campaign.stopped'`,
  );
/** campaign.send jobs written for the recipients of the campaign. */
const sendJobs = (campaignId: string) =>
  w.rows(sql`SELECT 1 FROM outbox_events WHERE event_type = 'queue.job'
      AND payload->>'type' = 'campaign.send'
      AND payload->'data'->>'recipientId' IN (SELECT id::text FROM campaign_recipients
        WHERE campaign_id = ${campaignId}::uuid)`);

const setSession = (account: string, state: SessionState) =>
  w.exec(`UPDATE channel_accounts SET session_state = $2 WHERE id = $1`, [account, state]);
const statusEvent = (state: SessionState, tenantId = w.tenant, account = w.accA) =>
  channelDownSubscription.handle({
    eventId: uuidv7(),
    tenantId,
    data: { channelAccountId: account, state, reason: null, at: new Date().toISOString() },
  });
/** The owner's resume through the HTTP route (S6-08, unchanged). */
async function resume(id: string): Promise<void> {
  const [row] = await w.rows<{ version: number }>(
    sql`SELECT version FROM campaigns WHERE id = ${id}::uuid`,
  );
  const r = await w.call('owner', 'POST', `/campaigns/${id}/resume`, { version: row!.version });
  expect(r.status, r.text).toBe(200);
  expect((json(r.text) as unknown as Campaign).status).toBe('running');
}

const PAUSED_DOWN = { status: 'auto_paused', reason: 'channel_down' };

it('a channel drop pauses every running campaign of the account channel_down, once', async () => {
  const a1 = await forced('running');
  const a2 = await forced('running');
  const b = await forced('running', 'B');
  const s = await forced('scheduled');
  await setSession(w.accA, 'qr_required');
  await statusEvent('qr_required');
  for (const id of [a1, a2]) {
    expect(await campaignOf(id)).toEqual(PAUSED_DOWN);
    expect(await pauses(id)).toEqual([{ from: 'running', reason: 'channel_down', actor: null }]);
    expect(await stopAudits(id)).toEqual([{ actor: 'system', after: { reason: 'channel_down' } }]);
  }
  expect(await campaignOf(b)).toEqual({ status: 'running', reason: null });
  expect(await campaignOf(s)).toEqual({ status: 'scheduled', reason: null });

  // The same event delivered again: nothing more.
  await statusEvent('qr_required');
  for (const id of [a1, a2]) {
    expect(await pauses(id)).toHaveLength(1);
    expect(await stopAudits(id)).toHaveLength(1);
  }
});

it('taken_over and blocked pause too', async () => {
  for (const state of ['taken_over', 'blocked'] as const) {
    await setSession(w.accA, 'connected');
    const id = await forced('running');
    await setSession(w.accA, state);
    await statusEvent(state);
    expect(await campaignOf(id)).toEqual(PAUSED_DOWN);
  }
});

it('a stale event (the account reconnected) or a non-down state pauses nothing', async () => {
  const id = await forced('running');
  // Stale: the DB already says connected.
  await statusEvent('qr_required');
  expect(await campaignOf(id)).toEqual({ status: 'running', reason: null });
  // disconnected / connecting do not stop campaigns (the gateway reconnects on its own).
  await setSession(w.accA, 'qr_required');
  await statusEvent('disconnected');
  await statusEvent('connecting');
  expect(await campaignOf(id)).toEqual({ status: 'running', reason: null });
  expect(await pauses(id)).toEqual([]);
});

it("another tenant's event naming this account pauses nothing", async () => {
  const id = await forced('running');
  await setSession(w.accA, 'qr_required');
  await statusEvent('qr_required', w.otherTenant, w.accA);
  expect(await campaignOf(id)).toEqual({ status: 'running', reason: null });
  expect(await pauses(id)).toEqual([]);
});

it('a final failed not_connected pauses every running campaign of its account channel_down', async () => {
  const { c, targets } = await queuedWithMessages(1);
  const other = await forced('running');
  const b = await forced('running', 'B');
  const t = targets[0]!;
  await withTenant(w.tenant, (tx) => markSendFailed(tx, t, 'not_connected'));
  await withTenant(w.tenant, (tx) => evaluateCampaignOfMessage(tx, t.id));
  for (const id of [c.id, other]) {
    expect(await campaignOf(id)).toEqual(PAUSED_DOWN);
    expect(await pauses(id)).toEqual([{ from: 'running', reason: 'channel_down', actor: null }]);
  }
  expect(await campaignOf(b)).toEqual({ status: 'running', reason: null });
});

it('a resumed campaign is not paused again from an old not_connected result', async () => {
  const { c, targets } = await queuedWithMessages(2);
  await withTenant(w.tenant, (tx) => markSendFailed(tx, targets[0]!, 'not_connected'));
  await withTenant(w.tenant, (tx) => evaluateCampaignOfMessage(tx, targets[0]!.id));
  expect(await campaignOf(c.id)).toEqual(PAUSED_DOWN);
  // The account is up; the owner resumes: the first recipient, whose message never left, is fed
  // again. The second recipient's message is still unsettled.
  await resume(c.id);
  expect(await run(c.id)).toBe(FEED_TICK_MS);
  expect((await recipients(c.id)).map((r) => r.status)).toEqual(['queued', 'queued']);
  expect(await campaignOf(c.id)).toEqual({ status: 'running', reason: null });
  expect(await pauses(c.id)).toHaveLength(1);
});

it('a resume while the account is still down is paused again by the next tick, nothing queued', async () => {
  const { c } = await snapshotted(1);
  await setSession(w.accA, 'qr_required');
  await statusEvent('qr_required');
  expect(await campaignOf(c.id)).toEqual(PAUSED_DOWN);
  await resume(c.id);
  expect(await run(c.id)).toBeNull();
  expect(await campaignOf(c.id)).toEqual(PAUSED_DOWN);
  expect(await pauses(c.id)).toHaveLength(2);
  expect(await sendJobs(c.id)).toEqual([]);
  expect((await recipients(c.id)).map((r) => r.status)).toEqual(['pending']);
});

it('the feed tick pauses on a down account (pub/sub lost); a resume after reconnect rechecks rules', async () => {
  const { c, customers } = await snapshotted(2);
  await setSession(w.accA, 'qr_required');
  // No event: the durable path.
  expect(await run(c.id)).toBeNull();
  expect(await campaignOf(c.id)).toEqual(PAUSED_DOWN);
  expect(await sendJobs(c.id)).toEqual([]);
  // While paused, one customer opts out; the account reconnects; the owner resumes.
  await w.exec(
    `INSERT INTO opt_outs (tenant_id, customer_id, status, source, changed_by, changed_at)
     VALUES ($1, $2, 'opted_out', 'staff', $3, now())`,
    [w.tenant, customers[0], w.actors.owner.userId],
  );
  await setSession(w.accA, 'connected');
  await resume(c.id);
  expect(await run(c.id)).toBe(FEED_TICK_MS);
  const rows = await recipients(c.id);
  expect(rows.find((r) => r.customer === customers[0])).toMatchObject({
    status: 'skipped',
    reason: 'opted_out',
  });
  expect(rows.find((r) => r.customer === customers[1])).toMatchObject({ status: 'queued' });
  expect(await campaignOf(c.id)).toEqual({ status: 'running', reason: null });
});

// Last of the main tenant: the account stays removed.
it('a removed account: the feed tick pauses channel_down and queues nothing', async () => {
  const { c } = await snapshotted(1);
  await w.exec(
    `UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped', removed_at = now()
     WHERE id = $1`,
    [w.accA],
  );
  expect(await run(c.id)).toBeNull();
  expect(await campaignOf(c.id)).toEqual(PAUSED_DOWN);
  expect(await stopAudits(c.id)).toEqual([{ actor: 'system', after: { reason: 'channel_down' } }]);
  expect(await sendJobs(c.id)).toEqual([]);
});

// The other tenant is suspended from here on (its sessions are cut for good).
const tenantStop = withCampaignTenantStop(tenantSuspendedSubscription);
const suspendedEvent = (tenantId: string, payloadTenant = tenantId) =>
  tenantStop.handle({
    eventId: uuidv7(),
    tenantId,
    data: {
      tenantId: payloadTenant,
      status: 'suspended',
      sessionCutoffAt: new Date().toISOString(),
      changedAt: new Date().toISOString(),
    },
  });
const foreignForced = async (status: 'running' | 'scheduled' | null): Promise<string> => {
  const c = await w.create('foreign');
  if (status !== null) await w.force(c.id, status, w.otherTenant);
  return c.id;
};
const revokedSessions = async () =>
  (
    await inTenant<{ n: number }>(
      w.otherTenant,
      sql`SELECT count(*)::int AS n FROM user_sessions
        WHERE user_id = ${w.actors.foreign.userId}::uuid AND revoke_reason = 'tenant_suspended'`,
    )
  )[0]!.n;
const PAUSED_SUSPENDED = { status: 'auto_paused', reason: 'tenant_suspended' };

it('tenant.suspended pauses running campaigns tenant_suspended next to the session sweep', async () => {
  const f1 = await foreignForced('running');
  const f2 = await foreignForced('running');
  const fs = await foreignForced('scheduled');
  const later = await foreignForced(null);
  const due = await foreignForced('scheduled');
  await asOwnerTenant(w.otherTenant, async (c) => {
    await c.query(`UPDATE campaigns SET starts_at = now() - interval '1 minute' WHERE id = $1`, [
      due,
    ]);
    await c.query(
      `UPDATE tenants SET status = 'suspended', session_cutoff_at = COALESCE(session_cutoff_at, now())
       WHERE id = $1`,
      [w.otherTenant],
    );
  });
  const desired = () =>
    inTenant<{ desired: string }>(
      w.otherTenant,
      sql`SELECT desired_state AS desired FROM channel_accounts
        WHERE tenant_id = current_setting('app.tenant_id')::uuid ORDER BY id`,
    );
  const before = await desired();

  // A payload tenant that is not the channel's: refused before anything runs.
  await expect(suspendedEvent(w.otherTenant, w.tenant)).rejects.toThrow('TENANT_MISMATCH');
  expect(await campaignOf(f1, w.otherTenant)).toEqual({ status: 'running', reason: null });
  expect(await revokedSessions()).toBe(0);

  await suspendedEvent(w.otherTenant);
  for (const id of [f1, f2]) {
    expect(await campaignOf(id, w.otherTenant)).toEqual(PAUSED_SUSPENDED);
    expect(await pauses(id, w.otherTenant)).toEqual([
      { from: 'running', reason: 'tenant_suspended', actor: null },
    ]);
    expect(await stopAudits(id, w.otherTenant)).toEqual([
      { actor: 'system', after: { reason: 'tenant_suspended' } },
    ]);
  }
  expect(await campaignOf(fs, w.otherTenant)).toEqual({ status: 'scheduled', reason: null });
  expect(await revokedSessions()).toBeGreaterThan(0);
  // The listener keeps receiving: the accounts' desired_state is unchanged.
  expect(await desired()).toEqual(before);

  // Delivered again: nothing more.
  await suspendedEvent(w.otherTenant);
  expect(await pauses(f1, w.otherTenant)).toHaveLength(1);

  // Pub/sub lost for a campaign running after the event: the feed tick pauses it.
  await w.force(later, 'running', w.otherTenant);
  expect(await run(later, w.otherTenant)).toBeNull();
  expect(await campaignOf(later, w.otherTenant)).toEqual(PAUSED_SUSPENDED);

  // A due scheduled campaign starts, then pauses before any send; a second run does nothing.
  expect(await run(due, w.otherTenant)).toBeNull();
  expect(await run(due, w.otherTenant)).toBeNull();
  expect(await campaignOf(due, w.otherTenant)).toEqual(PAUSED_SUSPENDED);
  expect(
    await inTenant(
      w.otherTenant,
      sql`SELECT from_status AS "from", to_status AS "to" FROM campaign_status_history
        WHERE campaign_id = ${due}::uuid ORDER BY created_at, id`,
    ),
  ).toEqual(
    expect.arrayContaining([
      { from: 'scheduled', to: 'running' },
      { from: 'running', to: 'auto_paused' },
    ]),
  );
  expect(
    await inTenant(
      w.otherTenant,
      sql`SELECT 1 FROM campaign_recipients WHERE campaign_id = ${due}::uuid
        AND message_id IS NOT NULL`,
    ),
  ).toEqual([]);
});
