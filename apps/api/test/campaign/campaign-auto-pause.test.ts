// S6-10b (Q-53 (a), erd.md decision 45): a running campaign is evaluated after each final result
// and on each feed tick. More than the threshold % failed among its newest 20 results (at least
// 10; not_connected / channel_removed not counted) moves it running -> auto_paused(error_rate)
// exactly once (history, outbox, audit campaign.stopped actor system), and its queued recipients
// without a message go back to pending. The threshold is the tighter of the snapshot and the
// tenant's settings. Only a running campaign of the caller's tenant is evaluated.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  evaluateCampaign,
  lockCampaign,
} from '../../src/modules/campaign/campaign-outcome.repository.js';
import {
  prepareCampaignSend,
  recheckCampaignRetry,
} from '../../src/modules/campaign/campaign-send.repository.js';
import { applyCampaignTransition } from '../../src/modules/campaign/campaign-transition.repository.js';
import { withTenant } from '../../src/platform/db/index.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

let w: Awaited<ReturnType<typeof transitionWorld>>;
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});

const NOW = Date.now();

/** A running campaign of the main tenant on account A; its snapshot threshold is `pct`. It has
 * work left (one queued recipient without a message), so an evaluation that does not pause it
 * cannot complete it either. */
async function running(pct = 10): Promise<string> {
  const c = await w.create('ma');
  await w.force(c.id, 'running');
  await w.exec(`UPDATE campaigns SET rules_snapshot = $2::jsonb WHERE id = $1`, [
    c.id,
    JSON.stringify({ autoPauseErrorPct: pct }),
  ]);
  await queued(c.id);
  return c.id;
}

/** A customer with a `done` user thread on account A; returns both ids. */
async function customer(): Promise<{ customer: string; conversation: string }> {
  const id = uuidv7();
  const conversation = uuidv7();
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${id}, ${w.tenant}, 'manual', 'Khach ' || ${id})`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_id)
      VALUES (${conversation}, ${w.tenant}, ${w.A}, ${w.accA}, ${id}, 'user',
        ${`thr-${uuidv7()}`}, 'done', now(), now(), ${uuidv7()})`);
  });
  return { customer: id, conversation };
}

/** Settled results of `campaignId`, oldest first (`sent` or `failed:<code>`): the last one is the
 * newest (decided_at one second apart, the newest one second ago; `later`: one millisecond apart
 * from now on, so after anything committed before this call). */
async function results(campaignId: string, list: string[], later = false): Promise<void> {
  const n = list.length;
  for (const [i, item] of list.entries()) {
    const [status, code] = item.split(':');
    const { customer: id, conversation } = await customer();
    await w.exec(
      `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
         conversation_id, status, reason_code, queued_at, decided_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() - interval '1 hour',
         CASE WHEN $10::boolean THEN now() + ($9::int * interval '1 millisecond')
           ELSE now() - ($9::int * interval '1 second') END)`,
      [
        uuidv7(),
        w.tenant,
        campaignId,
        w.accA,
        id,
        conversation,
        status,
        code ?? null,
        later ? i + 1 : n - i,
        later,
      ],
    );
  }
}
const many = (n: number, item: string) => Array.from({ length: n }, () => item);

/** A queued recipient of `campaignId`; `message`: with a message link (being retried). */
async function queued(campaignId: string, message?: string): Promise<string> {
  const { customer: id, conversation } = await customer();
  const recipientId = uuidv7();
  await w.exec(
    `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
       conversation_id, status, queued_at, message_id, message_sent_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'queued', now(), $7::uuid,
       CASE WHEN $7::uuid IS NULL THEN NULL ELSE now() END)`,
    [recipientId, w.tenant, campaignId, w.accA, id, conversation, message ?? null],
  );
  return recipientId;
}

const evaluate = (campaignId: string, tenant = w.tenant) =>
  withTenant(tenant, (tx) => evaluateCampaign(tx, campaignId));
const campaignOf = async (id: string) =>
  (
    await w.rows<{
      status: string;
      reason: string | null;
      paused: boolean;
      pausedBy: string | null;
    }>(sql`SELECT status, pause_reason AS reason, paused_at IS NOT NULL AS paused,
        paused_by::text AS "pausedBy"
      FROM campaigns WHERE id = ${id}::uuid`)
  )[0];
const pauses = (id: string) =>
  w.rows<{ from: string; reason: string | null; actor: string | null }>(sql`SELECT
      from_status AS "from", reason_code AS reason, actor_user_id::text AS actor
    FROM campaign_status_history
    WHERE campaign_id = ${id}::uuid AND to_status = 'auto_paused'`);
const stopAudits = (id: string) =>
  w.rows<{ actor: string; after: unknown }>(sql`SELECT actor_kind AS actor, after FROM audit_logs
    WHERE object_id = ${id}::uuid AND action = 'campaign.stopped'`);
const pauseEvents = (id: string) =>
  w.rows<{ from: string; reason: string | null }>(sql`SELECT payload->>'from' AS "from",
      payload->>'reasonCode' AS reason
    FROM outbox_events WHERE event_type = 'campaign.status_changed'
      AND payload->>'campaignId' = ${id} AND payload->>'to' = 'auto_paused'`);
const recipientOf = async (id: string) =>
  (
    await w.rows<{ status: string; queued: boolean; message: string | null }>(sql`SELECT status,
        queued_at IS NOT NULL AS queued, message_id::text AS message
      FROM campaign_recipients WHERE id = ${id}::uuid`)
  )[0];

it('17 sent and 3 failed of 20 pauses the campaign error_rate once (history, audit, outbox)', async () => {
  const id = await running();
  await results(id, [...many(17, 'sent'), ...many(3, 'failed:temporary')]);
  expect(await evaluate(id)).toBe('paused');
  expect(await campaignOf(id)).toEqual({
    status: 'auto_paused',
    reason: 'error_rate',
    paused: true,
    pausedBy: null,
  });
  expect(await pauses(id)).toEqual([{ from: 'running', reason: 'error_rate', actor: null }]);
  expect(await stopAudits(id)).toEqual([{ actor: 'system', after: { reason: 'error_rate' } }]);
  expect(await pauseEvents(id)).toEqual([{ from: 'running', reason: 'error_rate' }]);

  // A later failure evaluates an auto_paused campaign: nothing more.
  await results(id, ['failed:temporary']);
  expect(await evaluate(id)).toBe('none');
  expect(await pauses(id)).toHaveLength(1);
  expect(await stopAudits(id)).toHaveLength(1);
  expect(await pauseEvents(id)).toHaveLength(1);
});

it('exactly the threshold (2 failed of 20 at 10 %) keeps the campaign running', async () => {
  const id = await running();
  await results(id, [...many(18, 'sent'), ...many(2, 'failed:temporary')]);
  expect(await evaluate(id)).toBe('none');
  expect(await campaignOf(id)).toMatchObject({ status: 'running', reason: null });
});

it('fewer than 10 results never pause, even 5 failed of 9', async () => {
  const id = await running();
  await results(id, [...many(4, 'sent'), ...many(5, 'failed:blocked')]);
  expect(await evaluate(id)).toBe('none');
  expect(await campaignOf(id)).toMatchObject({ status: 'running' });
});

it.each([122, 126])('failures with Zalo code %i are not counted', async (code) => {
  const id = await running();
  await results(id, [...many(10, 'sent'), ...many(9, 'failed:invalid_recipient')]);
  // Without the 126 message the same failures would pause.
  const { rows } = await w.exec(
    `SELECT id, conversation_id FROM campaign_recipients WHERE campaign_id = $1 AND status = 'failed'`,
    [id],
  );
  for (const r of rows as { id: string; conversation_id: string }[]) {
    const message = uuidv7();
    await w.exec(
      `INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id, direction,
         origin, msg_type, content_kind, text, external_message_id, send_status, send_error,
         send_sdk_code, received_at)
       SELECT $2, tenant_id, now(), id, channel_account_id, 'outbound', 'campaign', 'webchat', 'text', 'x',
         $3, 'failed', 'invalid_recipient', $4::int, now() FROM conversations WHERE id = $1`,
      [r.conversation_id, message, uuidv7(), code],
    );
    await w.exec(
      `UPDATE campaign_recipients SET message_id = m.id, message_sent_at = m.sent_at
       FROM messages m WHERE campaign_recipients.id = $1 AND m.id = $2`,
      [r.id, message],
    );
  }
  expect(await evaluate(id)).toBe('none');
  expect(await campaignOf(id)).toMatchObject({ status: 'running' });
});

it('not_connected and channel_removed failures are not counted', async () => {
  const id = await running();
  await results(id, [
    ...many(10, 'sent'),
    ...many(5, 'failed:not_connected'),
    ...many(5, 'failed:channel_removed'),
  ]);
  expect(await evaluate(id)).toBe('none');
  expect(await campaignOf(id)).toMatchObject({ status: 'running' });
  expect(await pauses(id)).toEqual([]);
});

it("the tenant's tighter threshold (5 %) pauses 2 failed of 20 (decision 45)", async () => {
  const id = await running(10);
  await results(id, [...many(18, 'sent'), ...many(2, 'failed:temporary')]);
  const setPct = (pct: number | null) =>
    w.exec(
      `UPDATE tenants SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{campaign}',
         CASE WHEN $2::int IS NULL THEN COALESCE(settings->'campaign', '{}'::jsonb) - 'autoPauseErrorPct'
           ELSE COALESCE(settings->'campaign', '{}'::jsonb) || jsonb_build_object('autoPauseErrorPct', $2::int)
         END)
       WHERE id = $1`,
      [w.tenant, pct],
    );
  await setPct(5);
  try {
    expect(await evaluate(id)).toBe('paused');
  } finally {
    await setPct(null);
  }
  expect(await campaignOf(id)).toMatchObject({ status: 'auto_paused', reason: 'error_rate' });
});

it('only the newest 20 results count: 5 old failures then 2 failed of the 20 newest', async () => {
  const id = await running();
  await results(id, [
    ...many(5, 'failed:temporary'),
    ...many(18, 'sent'),
    ...many(2, 'failed:temporary'),
  ]);
  expect(await evaluate(id)).toBe('none');
  expect(await campaignOf(id)).toMatchObject({ status: 'running' });
});

it('two evaluations racing pause once', async () => {
  const id = await running();
  await results(id, [...many(17, 'sent'), ...many(3, 'failed:temporary')]);
  const out = await Promise.all([evaluate(id), evaluate(id)]);
  expect([...out].sort()).toEqual(['none', 'paused']);
  expect(await pauses(id)).toHaveLength(1);
  expect(await stopAudits(id)).toHaveLength(1);
});

it('a queued recipient without a message goes back to pending and is never sent', async () => {
  const id = await running();
  const waiting = await queued(id);
  await results(id, [...many(17, 'sent'), ...many(3, 'failed:temporary')]);
  expect(await evaluate(id)).toBe('paused');
  expect(await recipientOf(waiting)).toEqual({ status: 'pending', queued: false, message: null });
  const made = await withTenant(w.tenant, (tx) =>
    prepareCampaignSend(tx, { recipientId: waiting, accountId: w.accA, now: NOW }),
  );
  expect(made).toEqual({ kind: 'gone' });
  expect(
    await w.rows(sql`SELECT 1 FROM messages m JOIN campaign_recipients r
      ON r.conversation_id = m.conversation_id
      WHERE r.id = ${waiting}::uuid AND m.direction = 'outbound'`),
  ).toEqual([]);
});

it('a recipient whose message is being retried waits while the campaign is auto_paused', async () => {
  const id = await running();
  const message = uuidv7();
  const retried = await queued(id, message);
  await results(id, [...many(17, 'sent'), ...many(3, 'failed:temporary')]);
  expect(await evaluate(id)).toBe('paused');
  // Its message exists: it stays queued with it, its job settles it.
  expect(await recipientOf(retried)).toEqual({ status: 'queued', queued: true, message });
  const out = await withTenant(w.tenant, (tx) =>
    recheckCampaignRetry(tx, { messageId: message, accountId: w.accA, now: NOW }),
  );
  expect(out).toEqual({ kind: 'wait' });
});

it("another tenant's evaluation of this campaign's id changes nothing", async () => {
  const id = await running();
  await results(id, [...many(17, 'sent'), ...many(3, 'failed:temporary')]);
  expect(await evaluate(id, w.otherTenant)).toBe('none');
  expect(await campaignOf(id)).toMatchObject({ status: 'running', reason: null });
  expect(await pauses(id)).toEqual([]);
  // Its own tenant pauses it.
  expect(await evaluate(id)).toBe('paused');
});

it('a manually paused campaign is not evaluated', async () => {
  const id = await running();
  await results(id, [...many(17, 'sent'), ...many(3, 'failed:temporary')]);
  await w.force(id, 'paused');
  expect(await evaluate(id)).toBe('none');
  expect(await campaignOf(id)).toMatchObject({ status: 'paused', reason: 'manual' });
  expect(await pauses(id)).toEqual([]);
});

it('after a resume only results decided since then count; enough new failures pause again', async () => {
  const id = await running();
  await results(id, [...many(17, 'sent'), ...many(3, 'failed:temporary')]);
  expect(await evaluate(id)).toBe('paused');
  // The owner's resume (CampaignTransitionService.resume): auto_paused -> running.
  await withTenant(w.tenant, async (tx) => {
    const row = await lockCampaign(tx, id);
    if (row === undefined) throw new Error('campaign missing');
    await applyCampaignTransition(tx, null, {
      row,
      to: 'running',
      version: row.version,
      actorUserId: null,
      reasonCode: null,
      set: [sql`pause_reason = NULL, paused_at = NULL, paused_by = NULL`],
      audit: null,
    });
  });
  // The first feed tick after the resume does not read the results that paused it.
  expect(await evaluate(id)).toBe('none');
  expect(await campaignOf(id)).toMatchObject({ status: 'running', reason: null });
  expect(await pauses(id)).toHaveLength(1);
  // New results after the resume are counted on their own.
  await results(id, [...many(7, 'sent'), ...many(3, 'failed:temporary')], true);
  expect(await evaluate(id)).toBe('paused');
  expect(await pauses(id)).toHaveLength(2);
});

/** A system transition of `id` to `to` as the real path writes it (CAS on version, history row). */
const move = (id: string, to: 'pending_approval' | 'scheduled' | 'running') =>
  withTenant(w.tenant, async (tx) => {
    const row = await lockCampaign(tx, id);
    if (row === undefined) throw new Error('campaign missing');
    await applyCampaignTransition(tx, null, {
      row,
      to,
      version: row.version,
      actorUserId: null,
      reasonCode: null,
      set: to === 'pending_approval' ? [sql`pause_reason = NULL, paused_at = NULL`] : [],
      audit: null,
    });
  });

it('an auto-paused campaign edited, approved and started again does not re-read old failures', async () => {
  const id = await running();
  await results(id, [...many(17, 'sent'), ...many(3, 'failed:temporary')]);
  expect(await evaluate(id)).toBe('paused');
  // Edit (auto_paused -> pending_approval), approve (-> scheduled), dispatch (scheduled -> running).
  await move(id, 'pending_approval');
  await move(id, 'scheduled');
  await move(id, 'running');
  expect(await evaluate(id)).toBe('none');
  expect(await campaignOf(id)).toMatchObject({ status: 'running' });
  expect(await pauses(id)).toHaveLength(1);
  // New failures after it entered running again pause it.
  await results(id, [...many(7, 'sent'), ...many(3, 'failed:temporary')], true);
  expect(await evaluate(id)).toBe('paused');
  expect(await pauses(id)).toHaveLength(2);
});
