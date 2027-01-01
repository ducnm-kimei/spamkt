// S3-16c; US-INB-14; brainstorm §3.4-3.6; CLAUDE.md invariants 1, 2, 7, 10: the sla.check runner
// (createSlaCheckHandlers) on the Compose Postgres, as spa_app under RLS. The mark is written by the
// S3-16b path (applySlaMessage) and the job id read from its outbox row. The job context is only a
// context: inTenant = withTenant of the envelope tenant, delay throws a marker and records `ms`.
// Fresh provisioned tenants per test (real system roles); no Redis, no network.
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { createSlaCheckHandlers } from '../../src/modules/chat/sla/sla-check.js';
import { applySlaMessage, slaJobId } from '../../src/modules/chat/sla/sla.repository.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { updateTenantProfile } from '../../src/modules/tenant/tenant.repository.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { addStaff } from '../support/permission-world.js';
import { addInbound, addThread, type PushTenant, pushTenant } from '../support/push-world.js';

afterAll(async () => {
  await closeDatabase();
});

const iso = (column: string) =>
  sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);

class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}

const dialect = new PgDialect();
/** The real transaction, with each statement noted in `log` in order: the SQL text of
 * tx.execute, `select` for a query builder (findConversationInScope). Nothing else changes. */
function recorded(tx: Tx, log: string[]): Tx {
  return new Proxy(tx, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (key === 'execute') log.push(dialect.sqlToQuery(args[0] as SQL).sql);
        if (key === 'select') log.push('select');
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

/** Runs the real runner once with a context-only job; returns the delays it asked for. */
async function check(tenantId: string, conversationId: string, jobId: string, log?: string[]) {
  const runner = createSlaCheckHandlers()['sla.check']![1] as JobRunner;
  const delays: number[] = [];
  let thrown: unknown;
  try {
    await runner.run(
      { conversationId },
      {
        tenantId,
        jobId,
        inTenant: (fn) => withTenant(tenantId, (tx) => fn(log ? recorded(tx, log) : tx)),
        delay: async (ms) => {
          delays.push(ms);
          throw new Delayed(ms);
        },
        rateLimit: async () => {
          throw new Error('TEST_RATE_LIMIT_UNEXPECTED');
        },
      },
    );
  } catch (error) {
    thrown = error;
  }
  if (thrown !== undefined && !(thrown instanceof Delayed)) throw thrown;
  return delays;
}

/** A customer message `ageS` seconds old through the S3-16b write path; returns the job id. */
async function waiting(t: PushTenant, conversationId: string, ageS: number) {
  const messageId = await addInbound(t, conversationId, { ageS });
  return withTenant(t.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ sentAt: string }>(sql`SELECT
        ${iso('sent_at')} AS "sentAt" FROM messages WHERE id = ${messageId}`);
    await applySlaMessage(tx, {
      conversationId,
      messageId,
      sentAt: rows[0]!.sentAt,
      origin: 'customer',
      delivery: 'live',
      responderUserId: null,
    });
    const job = await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->>'type' = 'sla.check'
        AND payload->'data'->>'conversationId' = ${conversationId}`);
    expect(job.rows).toHaveLength(1);
    return job.rows[0]!.id;
  });
}

/** Everything the runner may have written for `conversationId` in tenant `t`. */
async function written(tenantId: string, conversationId: string) {
  return withTenant(tenantId, async (tx) => {
    const notes = await tx.execute<{ id: string; userId: string; refId: string | null }>(sql`SELECT
        id::text AS id, user_id::text AS "userId", ref_id::text AS "refId", dedupe_key AS "key"
      FROM notifications WHERE conversation_id = ${conversationId} AND kind = 'sla'
      ORDER BY user_id`);
    const ids = notes.rows.map((n) => n.id);
    const pushes = await tx.execute<{ notificationId: string }>(sql`SELECT
        payload->'data'->>'notificationId' AS "notificationId" FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->>'type' = 'push.notify'
      ORDER BY 1`);
    const bells = await tx.execute<{ payload: { userIds: string[] } }>(sql`SELECT payload
      FROM outbox_events WHERE event_type = 'notifications.changed' ORDER BY id`);
    const overdue = await tx.execute<{ payload: Record<string, unknown> }>(sql`SELECT payload
      FROM outbox_events WHERE event_type = 'conversation.sla_overdue'
        AND payload->>'conversationId' = ${conversationId}`);
    const conv = await tx.execute<{ awaiting: string | null; notified: string | null }>(sql`SELECT
        ${iso('awaiting_reply_since')} AS awaiting, ${iso('sla_notified_since')} AS notified
      FROM conversations WHERE id = ${conversationId}`);
    return {
      users: notes.rows.map((n) => n.userId),
      notes: notes.rows,
      pushes: pushes.rows.map((p) => p.notificationId).filter((id) => ids.includes(id)),
      allPushes: pushes.rows.length,
      bells: bells.rows.map((b) => b.payload),
      overdue: overdue.rows.map((o) => o.payload),
      conversation: conv.rows[0],
    };
  });
}

/** Active holders of the owner role (the provisioned owner may still be invited). */
async function activeOwners(t: PushTenant) {
  return withTenant(t.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`SELECT DISTINCT u.id::text AS id
      FROM users u JOIN user_branch_roles r ON r.user_id = u.id
      WHERE u.status = 'active' AND r.role_id = ${t.roleIds.owner}`);
    return rows.map((r) => r.id);
  });
}

async function world() {
  const t = await pushTenant(uuidv7());
  const owner = await addStaff(t, [{ loc: 'chain', role: 'owner' }]);
  const manager = await addStaff(t, [{ loc: 'q1', role: 'manager' }]);
  const sale = await addStaff(t, [{ loc: 'q1', role: 'sale' }]);
  const otherSale = await addStaff(t, [{ loc: 'q1', role: 'sale' }]);
  const managerQ3 = await addStaff(t, [{ loc: 'q3', role: 'manager' }]);
  const tech = await addStaff(t, [{ loc: 'q1', role: 'technician' }]);
  const owners = await activeOwners(t);
  expect(owners).toContain(owner);
  return { t, owner, owners, manager, sale, otherSale, managerQ3, tech };
}
const sorted = (ids: readonly string[]) => [...new Set(ids)].sort();

describe('sla.check runner (S3-16c)', () => {
  it('is registered on the reminder queue of the production worker', () => {
    const found = WORKER_REGISTRATIONS.filter((r) => r.queue === 'reminder');
    expect(found).toHaveLength(1);
    expect(Object.keys(found[0]!.handlers)).toEqual([
      'sla.check',
      'booking.proposal_expiry',
      'booking.pending_overdue',
      'appointment.notify',
      'shift.notify',
      'campaign.notify',
      'reminder.appointment',
      'customer.opt_out_detect',
      'call.ring_timeout',
    ]);
    expect(found[0]!.concurrency).toBe(4);
  });

  it('alerts the assignee and the managers once; a second run adds nothing', async () => {
    const w = await world();
    const { conversationId } = await addThread(w.t, { sales: [w.sale] });
    const jobId = await waiting(w.t, conversationId, 20 * 60);
    expect(await check(w.t.tenantId, conversationId, jobId)).toEqual([]);
    const first = await written(w.t.tenantId, conversationId);
    const expected = sorted([w.sale, w.manager, ...w.owners]);
    expect(first.users).toEqual(expected);
    for (const u of [w.otherSale, w.managerQ3, w.tech]) expect(first.users).not.toContain(u);
    const awaiting = first.conversation!.awaiting!;
    expect(first.conversation).toEqual({ awaiting, notified: awaiting });
    for (const n of first.notes) {
      expect(n).toMatchObject({ refId: null, key: `sla:${conversationId}:${awaiting}` });
    }
    expect(sorted(first.pushes)).toEqual(sorted(first.notes.map((n) => n.id)));
    expect(first.allPushes).toBe(first.notes.length);
    expect(first.bells).toHaveLength(1);
    expect(sorted(first.bells[0]!.userIds)).toEqual(expected);
    expect(first.overdue).toEqual([{ conversationId, awaitingReplySince: awaiting }]);
    // job runs twice → one alert
    expect(await check(w.t.tenantId, conversationId, jobId)).toEqual([]);
    expect(await written(w.t.tenantId, conversationId)).toEqual(first);
  });

  it('a stranger (queue, no assignee): managers and owners only, not the Sales of the queue', async () => {
    const w = await world();
    const { conversationId } = await addThread(w.t);
    const jobId = await waiting(w.t, conversationId, 20 * 60);
    await check(w.t.tenantId, conversationId, jobId);
    const got = await written(w.t.tenantId, conversationId);
    expect(got.users).toEqual(sorted([w.manager, ...w.owners]));
    expect(got.overdue).toHaveLength(1);
  });

  it('an assignee who lost the role or was disabled is not alerted', async () => {
    const w = await world();
    const disabled = await addStaff(w.t, [{ loc: 'q1', role: 'sale' }]);
    const { conversationId } = await addThread(w.t, { sales: [w.sale, disabled] });
    const jobId = await waiting(w.t, conversationId, 20 * 60);
    await withTenant(w.t.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      await tx.execute(sql`DELETE FROM user_branch_roles WHERE user_id = ${w.sale}`);
      await tx.execute(sql`UPDATE users SET status = 'disabled', disabled_at = now()
        WHERE id = ${disabled}`);
    });
    await check(w.t.tenantId, conversationId, jobId);
    const got = await written(w.t.tenantId, conversationId);
    expect(got.users).toEqual(sorted([w.manager, ...w.owners]));
  });

  // Review #696 (1): the compare-and-set locks the conversation row (ingest and replies wait on
  // it); every recipient permission read must be done before it, inserts right after.
  it('reads every recipient permission before it locks the conversation row', async () => {
    const w = await world();
    const { conversationId } = await addThread(w.t, { sales: [w.sale] });
    const jobId = await waiting(w.t, conversationId, 20 * 60);
    const log: string[] = [];
    await check(w.t.tenantId, conversationId, jobId, log);
    const casSql = /UPDATE\s+conversations\s+SET\s+sla_notified_since/i;
    const cas = log.findIndex((q) => casSql.test(q));
    expect(cas).toBeGreaterThan(-1);
    expect(log.lastIndexOf('select')).toBeGreaterThan(-1);
    expect(log.lastIndexOf('select')).toBeLessThan(cas);
    expect(log.slice(cas + 1).some((q) => /user_branch_roles|role_grants/i.test(q))).toBe(false);
    expect((await written(w.t.tenantId, conversationId)).users).toEqual(
      sorted([w.sale, w.manager, ...w.owners]),
    );
  });

  // Review #696 (2): the recipient cap applies after eligibility, not to the candidates: more
  // than SLA_RECIPIENTS_MAX low-privilege staff of the branch, all with smaller ids (UUID v7,
  // created first), still leave the branch manager alerted.
  it('a manager after more than 200 ineligible staff of the branch is still alerted', async () => {
    const t = await pushTenant(uuidv7());
    const ids = Array.from({ length: 230 }, () => uuidv7());
    const list = sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    await withTenant(t.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
        SELECT u, ${t.tenantId}::uuid, 'Nhan vien thu', u::text || '@spa.vn', 'active'
        FROM unnest(ARRAY[${list}]) AS u`);
      await tx.execute(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id)
        SELECT gen_random_uuid(), ${t.tenantId}::uuid, u, ${t.q1}::uuid, ${t.roleIds.technician}::uuid
        FROM unnest(ARRAY[${list}]) AS u`);
    });
    const manager = await addStaff(t, [{ loc: 'q1', role: 'manager' }]);
    expect(ids.every((id) => id < manager)).toBe(true);
    const { conversationId } = await addThread(t);
    const jobId = await waiting(t, conversationId, 20 * 60);
    await check(t.tenantId, conversationId, jobId);
    const got = await written(t.tenantId, conversationId);
    expect(got.users).toContain(manager);
    for (const id of ids) expect(got.users).not.toContain(id);
  });

  it('not due yet: one delay of at most 5 minutes, nothing written', async () => {
    const w = await world();
    const { conversationId } = await addThread(w.t, { sales: [w.sale] });
    const jobId = await waiting(w.t, conversationId, 2 * 60);
    const delays = await check(w.t.tenantId, conversationId, jobId);
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeGreaterThan(0);
    expect(delays[0]).toBeLessThanOrEqual(300_000);
    const got = await written(w.t.tenantId, conversationId);
    expect(got.notes).toEqual([]);
    expect(got.bells).toEqual([]);
    expect(got.overdue).toEqual([]);
    expect(got.conversation!.notified).toBeNull();
  });

  it.each(['stale job id', 'answered (mark null)', 'SLA off'] as const)(
    '%s: nothing',
    async (situation) => {
      const w = await world();
      const { conversationId } = await addThread(w.t, { sales: [w.sale] });
      let jobId = await waiting(w.t, conversationId, 20 * 60);
      if (situation === 'stale job id') {
        jobId = slaJobId(conversationId, '2026-01-01T00:00:00.000000Z');
      } else if (situation === 'answered (mark null)') {
        await withTenant(w.t.tenantId, (tx) =>
          tx.execute(sql`UPDATE conversations SET awaiting_reply_since = NULL
            WHERE id = ${conversationId}`),
        );
      } else {
        await withTenant(w.t.tenantId, (tx) =>
          updateTenantProfile(tx, w.t.tenantId, { slaMinutes: null }),
        );
      }
      expect(await check(w.t.tenantId, conversationId, jobId)).toEqual([]);
      const got = await written(w.t.tenantId, conversationId);
      expect(got.notes).toEqual([]);
      expect(got.bells).toEqual([]);
      expect(got.overdue).toEqual([]);
      expect(got.conversation!.notified).toBeNull();
    },
  );

  it("a tenant A job naming tenant B's conversation: nothing in either tenant", async () => {
    const a = await world();
    const b = await world();
    const { conversationId } = await addThread(b.t, { sales: [b.sale] });
    const jobId = await waiting(b.t, conversationId, 20 * 60);
    expect(await check(a.t.tenantId, conversationId, jobId)).toEqual([]);
    for (const tenantId of [a.t.tenantId, b.t.tenantId]) {
      const got = await written(tenantId, conversationId);
      expect(got.notes).toEqual([]);
      expect(got.overdue).toEqual([]);
      expect(got.bells).toEqual([]);
    }
    expect((await written(b.t.tenantId, conversationId)).conversation!.notified).toBeNull();
  });
});
