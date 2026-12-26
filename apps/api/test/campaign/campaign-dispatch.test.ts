// S6-09a: the campaign.dispatch runner waits for starts_at, checks plan and tenant, then moves
// scheduled → running and snapshots recipients in one transaction; a re-snapshot brings back the
// skipped/audience_changed rows that still match. Approve stores the request origin.
// S6-09b: a running campaign goes on to the feed loop; the cases run at a fixed clock outside the
// send window (21:00 VN), so the snapshot stays pending and the job waits for 08:00.
import { CAMPAIGN_LIMITS, PLAN_FEATURE_CAMPAIGN } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createCampaignDispatchHandlers,
  DISPATCH_FAULT_RETRY_MS,
  DISPATCH_GATE_RETRY_MS,
  FEED_FULL_RETRY_MS,
  FEED_TICK_MS,
} from '../../src/modules/campaign/campaign-dispatch.job.js';
import { evaluateCampaign } from '../../src/modules/campaign/campaign-outcome.repository.js';
import { withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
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
// The per-branch active limit only binds the HTTP approve case; forced rows ignore it.
beforeEach(async () => {
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
      pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running')`);
});

class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}
/** `HH:MM` local (Asia/Ho_Chi_Minh) tomorrow as UTC ms: always after the real clock. */
const tomorrowAt = (hm: string) =>
  Date.parse(
    `${new Date(Date.now() + 7 * 3_600_000 + 86_400_000).toISOString().slice(0, 10)}T${hm}:00+07:00`,
  );
const NIGHT = tomorrowAt('21:00');
/** From 21:00 to the next 08:00 VN (default window 08:00–20:00). */
const UNTIL_MORNING = 11 * 3_600_000;

/** Runs the registered campaign.dispatch v1 runner (or one on a fixed clock `now`); returns the
 * delay asked for, else null. */
async function run(
  campaignId: string,
  tenantId = w.tenant,
  now?: number,
  over: Partial<Parameters<JobRunner['run']>[1]> = {},
): Promise<number | null> {
  const handler =
    now === undefined
      ? WORKER_REGISTRATIONS.filter((r) => r.queue === 'campaign')
          .flatMap((r) => Object.entries(r.handlers))
          .find(([type]) => type === 'campaign.dispatch')?.[1]?.[1]
      : createCampaignDispatchHandlers({ now: () => now })['campaign.dispatch']?.[1];
  expect(handler, 'campaign.dispatch v1 must be registered on queue campaign').toBeDefined();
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
        ...over,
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
  const d = new Date(Date.UTC(2013, 0, 1 + dayN++)).toISOString().slice(0, 10);
  return { at: `${d}T05:00:00Z`, filter: { createdFrom: d, createdTo: d } };
};
type Day = ReturnType<typeof freshDay>;

/** A customer created on `day`, optionally merged, with a user thread on account A or B. */
async function customer(
  day: Day,
  opts: { thread?: 'A' | 'B'; merged?: string; source?: string } = {},
) {
  const id = uuidv7();
  const conversation = uuidv7();
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, created_at,
        full_name, merged_into_id, merged_at)
      VALUES (${id}, ${w.tenant}, ${opts.source ?? 'manual'}, ${day.at}::timestamptz, 'Khach ' || ${id},
        ${opts.merged ?? null}::uuid, CASE WHEN ${opts.merged ?? null}::uuid IS NULL THEN NULL ELSE now() END)`);
    if (opts.thread !== undefined) {
      const [branch, account] = opts.thread === 'A' ? [w.A, w.accA] : [w.B, w.accB];
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at)
        VALUES (${conversation}, ${w.tenant}, ${branch}, ${account}, ${id}, 'user',
          ${`thr-${uuidv7()}`}, 'open', now(), now())`);
    }
  });
  return { id, conversation: opts.thread === 'A' ? conversation : null };
}

const past = () => new Date(Date.now() - 60_000).toISOString();
/** A branch-A campaign forced to scheduled with `filter` and `startsAt` (filter version `version`, default 1). */
async function scheduled(filter: object, startsAt = past(), version = 1): Promise<Campaign> {
  const c = await w.create('ma');
  await w.exec(
    `UPDATE campaigns SET status = 'scheduled', starts_at = $2::timestamptz,
       filter_snapshot = $3::jsonb, filter_version = $5, rules_snapshot = '{}'::jsonb,
       approved_by = $4, approved_at = now()
     WHERE id = $1`,
    [c.id, startsAt, JSON.stringify(filter), w.actors.owner.userId, version],
  );
  return c;
}

type Recipient = {
  customer: string;
  conversation: string | null;
  status: string;
  reason: string | null;
  decided: boolean;
};
const state = (id: string, tenant = w.tenant) =>
  withTenant(tenant, async (tx) => {
    const one = async <T extends Record<string, unknown>>(q: ReturnType<typeof sql>) =>
      (await tx.execute<T>(q)).rows;
    return {
      status: (
        await one<{ status: string }>(sql`SELECT status FROM campaigns WHERE id = ${id}::uuid`)
      )[0]?.status,
      history: await one(sql`SELECT from_status AS "from", to_status AS "to", actor_user_id AS actor
        FROM campaign_status_history WHERE campaign_id = ${id}::uuid AND to_status = 'running'`),
      outbox: await one(sql`SELECT payload->>'from' AS "from", payload->>'to' AS "to"
        FROM outbox_events WHERE event_type = 'campaign.status_changed'
          AND payload->>'campaignId' = ${id} AND payload->>'to' = 'running'`),
      audits: (
        await one<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM audit_logs WHERE object_id = ${id}::uuid`,
        )
      )[0]!.n,
      recipients: await one<Recipient>(sql`SELECT customer_id::text AS customer,
          conversation_id::text AS conversation, status, reason_code AS reason,
          decided_at IS NOT NULL AS decided
        FROM campaign_recipients WHERE campaign_id = ${id}::uuid ORDER BY customer_id`),
    };
  });
const sorted = (list: Recipient[]) =>
  [...list].sort((a, b) => a.customer.localeCompare(b.customer));
const pendingOf = (c: { id: string; conversation: string | null }): Recipient => ({
  customer: c.id,
  conversation: c.conversation,
  status: 'pending',
  reason: null,
  decided: false,
});
const noThread = (id: string): Recipient => ({
  customer: id,
  conversation: null,
  status: 'skipped',
  reason: 'no_thread',
  decided: true,
});

it('waits until starts_at for a scheduled campaign in the future', async () => {
  const day = freshDay();
  await customer(day, { thread: 'A' });
  const t0 = Date.now();
  const c = await scheduled(day.filter, new Date(t0 + 3_600_000).toISOString());
  const ms = await run(c.id);
  expect(ms).not.toBeNull();
  expect(ms!).toBeGreaterThanOrEqual(3_600_000 - (Date.now() - t0));
  expect(ms!).toBeLessThanOrEqual(3_600_000);
  const s = await state(c.id);
  expect(s.status).toBe('scheduled');
  expect(s.recipients).toEqual([]);
  expect(s.history).toEqual([]);
});

it('starts a due campaign: running, pending with thread, skipped without, no audit', async () => {
  const day = freshDay();
  const withThread = [
    await customer(day, { thread: 'A' }),
    await customer(day, { thread: 'A' }),
    await customer(day, { thread: 'A' }),
  ];
  const lonely = await customer(day);
  const c = await scheduled(day.filter);
  const audits = (await state(c.id)).audits;
  expect(await run(c.id, w.tenant, NIGHT)).toBe(UNTIL_MORNING);
  const s = await state(c.id);
  expect(s.status).toBe('running');
  expect(sorted(s.recipients)).toEqual(sorted([...withThread.map(pendingOf), noThread(lonely.id)]));
  expect(s.history).toEqual([{ from: 'scheduled', to: 'running', actor: null }]);
  expect(s.outbox).toEqual([{ from: 'scheduled', to: 'running' }]);
  expect(s.audits).toBe(audits);
});

it('leaves out merged customers and skips a thread on another account', async () => {
  const day = freshDay();
  const kept = await customer(day, { thread: 'A' });
  await customer(day, { merged: kept.id });
  const elsewhere = await customer(day, { thread: 'B' });
  const c = await scheduled(day.filter);
  expect(await run(c.id, w.tenant, NIGHT)).toBe(UNTIL_MORNING);
  expect(sorted((await state(c.id)).recipients)).toEqual(
    sorted([pendingOf(kept), noThread(elsewhere.id)]),
  );
});

it('keeps every threaded customer when the snapshot hits the recipient limit', async () => {
  // Approval counts only threaded customers, so the LIMIT must cut the no_thread surplus,
  // never a threaded customer whose id sorts after the unthreaded ones.
  const day = freshDay();
  const limit = CAMPAIGN_LIMITS.recipientsPerCampaign;
  const lonely = Array.from({ length: limit }, () => uuidv7()).sort();
  await withTenant(w.tenant, (tx) =>
    tx.execute(sql`INSERT INTO customers (id, tenant_id, source, created_at,
        full_name)
      SELECT i.id, ${w.tenant}, 'manual', ${day.at}::timestamptz, 'Khach ' || i.id
      FROM unnest(${sql.param(lonely)}::uuid[]) AS i(id)`),
  );
  const threaded = await customer(day, { thread: 'A' });
  expect(threaded.id > lonely[lonely.length - 1]!).toBe(true);
  const c = await scheduled(day.filter);
  expect(await run(c.id, w.tenant, NIGHT)).toBe(UNTIL_MORNING);
  const { recipients } = await state(c.id);
  expect(recipients).toHaveLength(limit);
  expect(recipients.find((r) => r.customer === threaded.id)).toEqual(pendingOf(threaded));
  expect(recipients.filter((r) => r.status === 'skipped' && r.reason === 'no_thread')).toHaveLength(
    limit - 1,
  );
}, 60_000);

it('changes nothing on a second run', async () => {
  const day = freshDay();
  await customer(day, { thread: 'A' });
  await customer(day);
  const c = await scheduled(day.filter);
  expect(await run(c.id, w.tenant, NIGHT)).toBe(UNTIL_MORNING);
  const first = await state(c.id);
  expect(await run(c.id, w.tenant, NIGHT)).toBe(UNTIL_MORNING);
  expect(await state(c.id)).toEqual(first);
  expect(first.history).toHaveLength(1);
  expect(first.recipients).toHaveLength(2);
});

it('starts once when two runners race', async () => {
  const day = freshDay();
  for (let i = 0; i < 3; i++) await customer(day, { thread: 'A' });
  await customer(day);
  const c = await scheduled(day.filter);
  expect(await Promise.all([run(c.id, w.tenant, NIGHT), run(c.id, w.tenant, NIGHT)])).toEqual([
    UNTIL_MORNING,
    UNTIL_MORNING,
  ]);
  const s = await state(c.id);
  expect(s.status).toBe('running');
  expect(s.history).toHaveLength(1);
  expect(s.recipients).toHaveLength(4);
  expect(new Set(s.recipients.map((r) => r.customer)).size).toBe(4);
});

it('re-snapshot brings back skipped/audience_changed rows that still match, keeps the others', async () => {
  const day = freshDay();
  const back = await customer(day, { thread: 'A' });
  const otherDay = freshDay();
  const gone = await customer(otherDay, { thread: 'A' });
  const c = await scheduled(day.filter);
  for (const r of [back, gone])
    await w.exec(
      `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
         conversation_id, status, reason_code, decided_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'skipped', 'audience_changed', now())`,
      [uuidv7(), w.tenant, c.id, w.accA, r.id, r.conversation],
    );
  expect(await run(c.id, w.tenant, NIGHT)).toBe(UNTIL_MORNING);
  expect(sorted((await state(c.id)).recipients)).toEqual(
    sorted([
      pendingOf(back),
      {
        customer: gone.id,
        conversation: gone.conversation,
        status: 'skipped',
        reason: 'audience_changed',
        decided: true,
      },
    ]),
  );
});

// S6-09c: a row skipped by a dropped retry keeps its (failed) message. Its key (decision 42) is
// unique in message_keys, so a revived row could never be sent and would loop on that message: it
// stays skipped, message link kept, whatever that message's status (sent, in flight, failed).
it('re-snapshot leaves a skipped/audience_changed row that already has a message', async () => {
  const day = freshDay();
  const withMessage = await customer(day, { thread: 'A' });
  const c = await scheduled(day.filter);
  const recipientId = uuidv7();
  const messageId = uuidv7();
  await w.exec(
    `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
       conversation_id, status, reason_code, decided_at, queued_at, message_id, message_sent_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'skipped', 'audience_changed', now(), now(), $7, now())`,
    [recipientId, w.tenant, c.id, w.accA, withMessage.id, withMessage.conversation, messageId],
  );
  expect(await run(c.id, w.tenant, NIGHT)).toBe(UNTIL_MORNING);
  const rows = await w.rows<{ status: string; reason: string | null; message: string | null }>(
    sql`SELECT status, reason_code AS reason, message_id::text AS message
      FROM campaign_recipients WHERE id = ${recipientId}::uuid`,
  );
  expect(rows).toEqual([{ status: 'skipped', reason: 'audience_changed', message: messageId }]);
});

it('feeds a due campaign inside the send window: queued recipients, then the next tick', async () => {
  const day = freshDay();
  const list = [await customer(day, { thread: 'A' }), await customer(day, { thread: 'A' })];
  // The helper opens every thread; an open conversation would skip the customer (Q-54 (a)).
  await w.exec(`UPDATE conversations SET status = 'done' WHERE id = ANY($1::uuid[])`, [
    list.map((c) => c.conversation),
  ]);
  const c = await scheduled(day.filter);
  expect(await run(c.id, w.tenant, tomorrowAt('10:00'))).toBe(FEED_TICK_MS);
  const s = await state(c.id);
  expect(s.status).toBe('running');
  expect(s.recipients.map((r) => r.status)).toEqual(['queued', 'queued']);
  const jobs = await w.rows<{
    recipient: string;
  }>(sql`SELECT payload->'data'->>'recipientId' AS recipient
    FROM outbox_events WHERE event_type = 'queue.job' AND payload->>'type' = 'campaign.send'
      AND payload->'data'->>'recipientId' IN (SELECT id::text FROM campaign_recipients
        WHERE campaign_id = ${c.id}::uuid)`);
  expect(jobs).toHaveLength(2);
});

// Owner 26/12/2026 (segment-import-spec.md §4): a campaign on an uploaded list keeps up with it.
describe('a campaign whose segment is an uploaded list', () => {
  const DAY = tomorrowAt('10:00');
  /** The campaign, its list (lookups running) and `bring`, which joins a customer to the list. */
  async function onList() {
    const importId = uuidv7();
    // The fixture's campaigns share one segment: the lists of earlier cases are over.
    await w.exec(`UPDATE customer_imports SET lookup_status = 'done' WHERE segment_id IS NOT NULL`);
    const c = await scheduled({ importId }, past(), 2);
    await w.exec(
      `INSERT INTO customer_imports (id, tenant_id, created_by, confirmed_by, confirmed_at, status,
         file_key, file_bytes, row_count, branch_ids, preview_valid, preview_duplicate,
         preview_invalid, file_expires_at, completed_at, kind, lookup_account_id, segment_id,
         lookup_status)
       SELECT $1::uuid, tenant_id, $2::uuid, $2::uuid, now(), 'completed', 'tenants/' || tenant_id || '/imports/list',
         10, 10, '{}', 0, 0, 0, now() + interval '1 day', now(), 'match', $3, segment_id, 'running'
       FROM campaigns WHERE id = $4`,
      [importId, w.actors.owner.userId, w.accA, c.id],
    );
    let row = 1;
    const bring = async (customerId: string) => {
      await w.exec(
        `INSERT INTO customer_import_rows (tenant_id, import_id, row_number, outcome, matched_by,
           customer_id, applied_at) VALUES ($1, $2, $3, 'matched', 'zalo_id', $4, now())`,
        [w.tenant, importId, ++row, customerId],
      );
    };
    const lookups = (status: string) =>
      w.exec(`UPDATE customer_imports SET lookup_status = $2 WHERE id = $1`, [importId, status]);
    return { c, bring, lookups };
  }
  const person = async () => {
    const made = await customer(freshDay(), { thread: 'A' });
    await w.exec(`UPDATE conversations SET status = 'done' WHERE id = $1`, [made.conversation]);
    return made;
  };
  /** Every recipient of the campaign got their message. */
  const allSent = (id: string) =>
    w.exec(
      `UPDATE campaign_recipients SET status = 'sent', decided_at = now(),
         message_id = coalesce(message_id, gen_random_uuid()), message_sent_at = now()
       WHERE campaign_id = $1 AND status = 'queued'`,
      [id],
    );
  const statuses = async (id: string) =>
    Object.fromEntries((await state(id)).recipients.map((r) => [r.customer, r.reason ?? r.status]));

  it('sends to those the list brings later, once each, and ends only after the lookups', async () => {
    const { c, bring, lookups } = await onList();
    const first = await person();
    await bring(first.id);
    await run(c.id, w.tenant, DAY);
    expect(await statuses(c.id)).toEqual({ [first.id]: 'queued' });
    await allSent(c.id);

    // Nothing left to send, but the list is still being looked up.
    expect(await run(c.id, w.tenant, DAY)).toBe(FEED_FULL_RETRY_MS);
    expect((await state(c.id)).status).toBe('running');

    const later = await person();
    await bring(later.id);
    await run(c.id, w.tenant, DAY);
    expect(await statuses(c.id)).toEqual({ [first.id]: 'sent', [later.id]: 'queued' });
    await allSent(c.id);

    // The last customer arrives together with the end of the lookups: a send result must not
    // complete the campaign before the next tick has added them.
    const last = await person();
    await bring(last.id);
    await lookups('done');
    expect(await withTenant(w.tenant, (tx) => evaluateCampaign(tx, c.id))).toBe('none');
    await run(c.id, w.tenant, DAY);
    expect((await statuses(c.id))[last.id]).toBe('queued');
    await allSent(c.id);

    expect(await run(c.id, w.tenant, DAY)).toBeNull();
    expect((await state(c.id)).status).toBe('completed');
    expect(Object.values(await statuses(c.id))).toEqual(['sent', 'sent', 'sent']);
  });

  it('does not message again somebody reached under a profile merged since', async () => {
    const { c, bring } = await onList();
    const reached = await person();
    await bring(reached.id);
    await run(c.id, w.tenant, DAY);
    await allSent(c.id);
    const kept = await person();
    await w.exec(`UPDATE customers SET merged_into_id = $2, merged_at = now() WHERE id = $1`, [
      reached.id,
      kept.id,
    ]);
    await run(c.id, w.tenant, DAY);
    expect(await statuses(c.id)).toEqual({ [reached.id]: 'sent', [kept.id]: 'merged' });
  });

  it('adds nobody while paused, and catches up once it runs again', async () => {
    const { c, bring } = await onList();
    await bring((await person()).id);
    await run(c.id, w.tenant, DAY);
    await w.exec(
      `UPDATE campaigns SET status = 'paused', pause_reason = 'manual', paused_at = now(), paused_by = $2 WHERE id = $1`,
      [c.id, w.actors.owner.userId],
    );
    const later = await person();
    await bring(later.id);
    expect(await run(c.id, w.tenant, DAY)).toBeNull();
    expect((await statuses(c.id))[later.id]).toBeUndefined();
    await w.exec(
      `UPDATE campaigns SET status = 'running', pause_reason = NULL, paused_at = NULL, paused_by = NULL WHERE id = $1`,
      [c.id],
    );
    await run(c.id, w.tenant, DAY);
    expect((await statuses(c.id))[later.id]).toBe('queued');
  });

  it('brings back somebody whom an earlier audience left out, and still ends', async () => {
    const { c, bring, lookups } = await onList();
    const back = await person();
    const unreachable = await customer(freshDay());
    for (const r of [back, unreachable]) {
      await w.exec(
        `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id,
           customer_id, status, reason_code, decided_at)
         VALUES ($1, $2, $3, $4, $5, 'skipped', 'audience_changed', now())`,
        [uuidv7(), w.tenant, c.id, w.accA, r.id],
      );
    }
    await run(c.id, w.tenant, DAY); // Starts with an empty list.
    await bring(back.id);
    await bring(unreachable.id);
    await run(c.id, w.tenant, DAY);
    expect(await statuses(c.id)).toEqual({
      [back.id]: 'queued',
      [unreachable.id]: 'audience_changed',
    });
    await allSent(c.id);
    await lookups('done');
    expect(await run(c.id, w.tenant, DAY)).toBeNull();
    expect((await state(c.id)).status).toBe('completed');
  });

  it('outlives its last retry: a passing fault waits, a delay is left alone', async () => {
    const { c, bring } = await onList();
    await bring((await person()).id);
    const down = {
      inTenant: () => Promise.reject(Object.assign(new Error('x'), { code: 'ECONNRESET' })),
    };
    await expect(run(c.id, w.tenant, DAY, down)).rejects.toThrow();
    expect(await run(c.id, w.tenant, DAY, { ...down, finalAttempt: true })).toBe(
      DISPATCH_FAULT_RETRY_MS,
    );
    expect(await run(c.id, w.tenant, DAY, { finalAttempt: true })).toBe(FEED_TICK_MS);
  });

  it('tells the reader that the list is still growing', async () => {
    const { c, lookups } = await onList();
    const growing = async () =>
      (json((await w.call('owner', 'GET', `/campaigns/${c.id}`)).text) as { listGrowing?: boolean })
        .listGrowing;
    expect(await growing()).toBe(true);
    await lookups('done');
    expect(await growing()).toBe(false);
  });
});

it.each(['paused', 'cancelled'] as const)('leaves a %s campaign unchanged', async (status) => {
  const day = freshDay();
  await customer(day, { thread: 'A' });
  const c = await w.create('ma');
  await w.force(c.id, status);
  await w.exec(`UPDATE campaigns SET starts_at = now() - interval '1 minute' WHERE id = $1`, [
    c.id,
  ]);
  const before = await state(c.id);
  expect(await run(c.id)).toBeNull();
  expect(await state(c.id)).toEqual(before);
  expect(before.status).toBe(status);
});

it('retries later when the plan lacks campaign', async () => {
  const day = freshDay();
  await customer(day, { thread: 'A' });
  const c = await scheduled(day.filter);
  const features = (fn: 'array_remove' | 'array_append') =>
    w.exec(
      `UPDATE plans SET features = ${fn}(features, $2::text)
       WHERE id = (SELECT plan_id FROM subscriptions WHERE tenant_id = $1)`,
      [w.tenant, PLAN_FEATURE_CAMPAIGN],
    );
  await features('array_remove');
  try {
    expect(await run(c.id)).toBe(DISPATCH_GATE_RETRY_MS);
  } finally {
    await features('array_append');
  }
  const s = await state(c.id);
  expect(s.status).toBe('scheduled');
  expect(s.recipients).toEqual([]);
});

it('does nothing for a campaign of another tenant', async () => {
  const foreign = await w.create('foreign');
  await w.force(foreign.id, 'scheduled', w.otherTenant);
  const day = freshDay();
  await customer(day, { thread: 'A' });
  const mine = await scheduled(day.filter);
  const before = [await state(foreign.id, w.otherTenant), await state(mine.id)];
  expect(await run(foreign.id, w.tenant)).toBeNull();
  expect([await state(foreign.id, w.otherTenant), await state(mine.id)]).toEqual(before);
  expect(before[0]!.status).toBe('scheduled');
  expect(before[1]!.status).toBe('scheduled');
});

it('stores the request origin in link_origin on approve', async () => {
  await w.approval(true);
  const d = await w.create('ma');
  const submitted = await w.call('ma', 'POST', `/campaigns/${d.id}/submit`, { version: 1 });
  expect(submitted.status, submitted.text).toBe(200);
  const approved = await w.call('owner', 'POST', `/campaigns/${d.id}/approve`, { version: 2 });
  expect(approved.status, approved.text).toBe(200);
  expect((json(approved.text) as unknown as Campaign).status).toBe('scheduled');
  const [row] = await w.rows<{ origin: string | null }>(
    sql`SELECT link_origin AS origin FROM campaigns WHERE id = ${d.id}::uuid`,
  );
  expect(row!.origin).toMatch(/^http:\/\/ct-[0-9a-f-]+\.spa\.localhost:[0-9]+$/);
});

// Last: suspending a tenant cuts its sessions for good (tenants_session_cutoff).
// S6-10c (decision 49): a due campaign of a suspended tenant starts, then its first feed tick
// pauses it tenant_suspended before any send.
it('starts then pauses tenant_suspended when the tenant is suspended', async () => {
  const foreign = await w.create('foreign');
  await w.force(foreign.id, 'scheduled', w.otherTenant);
  await asOwnerTenant(w.otherTenant, async (c) => {
    await c.query(`UPDATE campaigns SET starts_at = now() - interval '1 minute' WHERE id = $1`, [
      foreign.id,
    ]);
    await c.query(`UPDATE tenants SET status = 'suspended' WHERE id = $1`, [w.otherTenant]);
  });
  expect(await run(foreign.id, w.otherTenant)).toBeNull();
  const s = await state(foreign.id, w.otherTenant);
  expect(s.status).toBe('auto_paused');
  expect(s.history).toEqual([{ from: 'scheduled', to: 'running', actor: null }]);
  // Nothing more on a second run.
  expect(await run(foreign.id, w.otherTenant)).toBeNull();
  expect((await state(foreign.id, w.otherTenant)).status).toBe('auto_paused');
});

// S18-06b: the snapshot is parsed with its stored version; v2 lists are honoured, a snapshot that
// does not parse fails the whole dispatch transaction (campaign stays scheduled, nothing sent).
it('v2 snapshot: include adds other-day customers, exclude drops, zalo_sync and merged stay out', async () => {
  const day = freshDay();
  const other = freshDay();
  const c1 = await customer(day, { thread: 'A' });
  const c2 = await customer(day, { thread: 'A' });
  const c3 = await customer(day, { thread: 'A' });
  const e = await customer(day, { thread: 'A' });
  const m = await customer(other, { merged: c1.id });
  const x = await customer(other, { thread: 'A' });
  const z = await customer(other, { thread: 'A', source: 'zalo_sync' });
  const c = await scheduled(
    { ...day.filter, includeCustomerIds: [x.id, z.id, m.id], excludeCustomerIds: [e.id] },
    past(),
    2,
  );
  expect(await run(c.id, w.tenant, NIGHT)).toBe(UNTIL_MORNING);
  const s = await state(c.id);
  expect(s.status).toBe('running');
  expect(sorted(s.recipients)).toEqual(sorted([c1, c2, c3, x].map(pendingOf)));
  const ids = s.recipients.map((r) => r.customer);
  for (const gone of [e.id, z.id, m.id]) expect(ids).not.toContain(gone);
});

it('v2 snapshot onlyIncluded: exactly the listed customers', async () => {
  const day = freshDay();
  const x = await customer(day, { thread: 'A' });
  const e = await customer(freshDay(), { thread: 'A' });
  await customer(day, { thread: 'A' });
  const c = await scheduled({ onlyIncluded: true, includeCustomerIds: [x.id, e.id] }, past(), 2);
  expect(await run(c.id, w.tenant, NIGHT)).toBe(UNTIL_MORNING);
  const s = await state(c.id);
  expect(s.status).toBe('running');
  expect(sorted(s.recipients)).toEqual(sorted([x, e].map(pendingOf)));
});

it('v2 snapshot {onlyIncluded:true} without ids: running with zero recipients', async () => {
  const day = freshDay();
  await customer(day, { thread: 'A' });
  const c = await scheduled({ onlyIncluded: true }, past(), 2);
  expect(await run(c.id, w.tenant, NIGHT)).toBe(UNTIL_MORNING);
  const s = await state(c.id);
  expect(s.status).toBe('running');
  expect(s.recipients).toEqual([]);
});

it.each([
  ['an unsupported version', { createdFrom: '2013-01-01' }, 3],
  ['a v2 snapshot with onlyIncluded and conditions', { onlyIncluded: true, tiers: ['vip'] }, 2],
])('rejects %s: stays scheduled with no recipients', async (_label, filter, version) => {
  const day = freshDay();
  await customer(day, { thread: 'A' });
  const c = await scheduled(filter, past(), version);
  await expect(run(c.id, w.tenant, NIGHT)).rejects.toThrow(
    'campaign filter snapshot is not parseable',
  );
  const s = await state(c.id);
  expect(s.status).toBe('scheduled');
  expect(s.recipients).toEqual([]);
});
