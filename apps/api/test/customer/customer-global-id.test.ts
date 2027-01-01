// S15-14b; ADR 0003 M13, M17, M18. Real spa_app, RLS and locks; synthetic globalIds and UIDs only.
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import {
  applyGlobalId,
  isCleanProvisional,
} from '../../src/modules/customer/customer-global-id.js';
import {
  applyMerge,
  customerLineage,
} from '../../src/modules/customer/customer-merge.repository.js';
import { mergeSource } from '../../src/modules/customer/timeline/profile-sources.js';
import type { TimelineContext } from '../../src/modules/customer/timeline/timeline-source.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
const audit = new AuditWriter();
const gid = () => `synthetic-gid-${uuidv7().replaceAll('-', '')}`;

async function world() {
  const tenantId = await createTestTenant(`Global id ${uuidv7()}`);
  const [branchId, userId, accountId] = [uuidv7(), uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${branchId}, ${tenantId}, ${`Branch ${branchId}`})`);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Owner', ${`${userId}@example.test`}, 'active')`);
    const created = await createChannelAccount(
      tx,
      { id: accountId, tenantId, branchId, kind: 'zalo_personal', createdBy: userId },
      1,
    );
    expect(created).toEqual({ ok: true, id: accountId });
  });
  return { tenantId, branchId, userId, accountId };
}
type World = Awaited<ReturnType<typeof world>>;

/** A customer with one zalo_uid identity and one 1-1 conversation on the world's account. */
async function customer(w: World, provisional = true) {
  const id = uuidv7();
  await withTenant(w.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, provisional)
      VALUES (${id}, ${w.tenantId}, 'zalo', ${provisional})`);
    await tx.execute(sql`INSERT INTO customer_identities
      (id, tenant_id, customer_id, kind, value, channel_account_id)
      VALUES (${uuidv7()}, ${w.tenantId}, ${id}, 'zalo_uid', ${`uid-${id}`}, ${w.accountId})`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, customer_id, channel_account_id,
      branch_id, thread_type, thread_id, status_at, last_message_at)
      VALUES (${uuidv7()}, ${w.tenantId}, ${id}, ${w.accountId}, ${w.branchId}, 'user',
        ${`thread-${id}`}, now(), now())`);
  });
  return id;
}
const apply = (w: World, uidOwner: string, globalId: string) =>
  withTenant(w.tenantId, (tx) =>
    applyGlobalId(tx, { globalId, accountId: w.accountId, uidOwner, audit }),
  );
const rows = <T extends Record<string, unknown>>(w: World, query: SQL) =>
  withTenant(w.tenantId, async (tx) => (await tx.execute<T>(query)).rows);
const globalRows = (w: World) =>
  rows<{ global_id: string; customer_id: string }>(
    w,
    sql`SELECT global_id, customer_id FROM customer_global_ids ORDER BY global_id`,
  );
const mergedInto = async (w: World, id: string) =>
  (
    await rows<{ m: string | null }>(
      w,
      sql`SELECT merged_into_id AS m FROM customers WHERE id = ${id}`,
    )
  )[0]!.m;
const conflicts = (w: World) =>
  rows<{ kind: string; customer_id: string; other_customer_id: string; status: string }>(
    w,
    sql`SELECT kind, customer_id, other_customer_id, status FROM customer_identity_conflicts`,
  );

/** K owns g (non-provisional); P is a fresh provisional profile. */
async function pair(w: World) {
  const g = gid();
  const k = await customer(w, false);
  expect(await apply(w, k, g)).toEqual({ outcome: 'attached', customerId: k });
  return { g, k, p: await customer(w) };
}

async function appointmentOf(tx: Tx, w: World, customerId: string) {
  const serviceId = uuidv7();
  await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes, resource_kind)
    VALUES (${serviceId}, ${w.tenantId}, 'Service', 30, 15, 'room')`);
  await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
    VALUES (${w.tenantId}, ${w.branchId}, ${serviceId})`);
  await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
    VALUES (${w.tenantId}, ${w.branchId}, ${w.userId}) ON CONFLICT DO NOTHING`);
  await tx.execute(sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id)
    VALUES (${w.tenantId}, ${w.branchId}, ${w.userId}, ${serviceId})`);
  await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
    performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
    VALUES (${uuidv7()}, ${w.tenantId}, ${customerId}, ${w.branchId}, ${serviceId}, ${w.userId},
      now() + interval '1 day', now() + interval '1 day 30 minutes',
      now() + interval '1 day 45 minutes', 'pending', 'staff', ${w.userId})`);
}

const BLOCKERS: Record<string, (tx: Tx, w: World, id: string) => Promise<unknown>> = {
  appointment: (tx, w, id) => appointmentOf(tx, w, id),
  note: (tx, w, id) =>
    tx.execute(sql`INSERT INTO customer_notes (id, tenant_id, customer_id, author_user_id, body)
      VALUES (${uuidv7()}, ${w.tenantId}, ${id}, ${w.userId}, 'Synthetic note')`),
  consent: (tx, w, id) =>
    tx.execute(sql`INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status,
      text_version, method, recorded_by) VALUES (${uuidv7()}, ${w.tenantId}, ${id}, ${w.branchId},
      'clinical_data', 'granted', 'v1', 'staff_attested', ${w.userId})`),
  tag: async (tx, w, id) => {
    const tagId = uuidv7();
    await tx.execute(sql`INSERT INTO customer_tag_defs (id, tenant_id, name, color)
      VALUES (${tagId}, ${w.tenantId}, ${`Tag ${tagId}`}, 'rose')`);
    await tx.execute(sql`INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
      VALUES (${w.tenantId}, ${id}, ${tagId}, ${w.userId})`);
  },
  manual_assignee: (tx, w, id) =>
    tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind, assigned_by)
      VALUES (${w.tenantId}, ${id}, ${w.userId}, 'sale', ${w.userId})`),
  second_identity: (tx, w, id) =>
    tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, value_bidx)
      VALUES (${uuidv7()}, ${w.tenantId}, ${id}, 'phone', '+84900000001', decode(repeat('ab', 32), 'hex'))`),
  app_account: (tx, w, id) =>
    tx.execute(sql`INSERT INTO customer_accounts (id, tenant_id, phone_enc, phone_bidx, key_version,
      phone_verified_at, customer_id, terms_accepted_at, terms_version)
      VALUES (${uuidv7()}, ${w.tenantId}, decode(repeat('01', 33), 'hex'),
        decode(repeat('cd', 32), 'hex'), 1, now(), ${id}, now(), 'v1')`),
  counter_code: (tx, w, id) =>
    tx.execute(sql`INSERT INTO customer_verification_codes
      (id,tenant_id,phone_enc,phone_bidx,key_version,purpose,source,issued_by,customer_id,
       code_digest,digest_key_version,expires_at,resend_after)
      VALUES (${uuidv7()},${w.tenantId},decode(repeat('01',33),'hex'),decode(repeat('ce',32),'hex'),
       1,'register','counter',${w.userId},${id},decode(repeat('02',32),'hex'),1,now()+interval '10 minutes',now())`),
  order: (tx, w, id) =>
    tx.execute(sql`INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by)
      VALUES (${uuidv7()}, ${w.tenantId}, ${id}, ${w.branchId}, ${w.userId})`),
  payment: (tx, w, id) =>
    tx.execute(sql`INSERT INTO customer_payments (id, tenant_id, customer_id, branch_id, amount_vnd,
      method, kind, actor_user_id) VALUES (${uuidv7()}, ${w.tenantId}, ${id}, ${w.branchId}, 1000,
      'cash', 'payment', ${w.userId})`),
  package: (tx, w, id) =>
    tx.execute(sql`INSERT INTO customer_packages (id, tenant_id, customer_id, title, created_by)
      VALUES (${uuidv7()}, ${w.tenantId}, ${id}, 'Synthetic package', ${w.userId})`),
  call: (tx, w, id) =>
    tx.execute(sql`INSERT INTO calls (id, tenant_id, branch_id, customer_id, direction, status)
      VALUES (${uuidv7()}, ${w.tenantId}, ${w.branchId}, ${id}, 'inbound', 'ringing')`),
  not_provisional: (tx, _w, id) =>
    tx.execute(sql`UPDATE customers SET provisional = false WHERE id = ${id}`),
};

describe('applyGlobalId (S15-14b)', () => {
  it('attaches a new g to the UID owner, then answers same on replay', async () => {
    const w = await world();
    const p = await customer(w);
    const g = gid();
    expect(await apply(w, p, g)).toEqual({ outcome: 'attached', customerId: p });
    expect(await apply(w, p, g)).toEqual({ outcome: 'same', customerId: p });
    expect(await globalRows(w)).toEqual([{ global_id: g, customer_id: p }]);
  });

  it('merges a clean provisional into the g owner by the system, ids only', async () => {
    const w = await world();
    const { g, k, p } = await pair(w);
    expect(await apply(w, p, g)).toEqual({ outcome: 'merged', customerId: k });
    expect(await mergedInto(w, p)).toBe(k);
    expect(
      await rows(w, sql`SELECT customer_id FROM customer_identities WHERE value = ${`uid-${p}`}`),
    ).toEqual([{ customer_id: k }]);
    expect(
      await rows(w, sql`SELECT customer_id FROM conversations WHERE thread_id = ${`thread-${p}`}`),
    ).toEqual([{ customer_id: k }]);
    const [merge] = await rows<{ id: string }>(
      w,
      sql`SELECT id, actor_kind, actor_user_id FROM customer_merges WHERE merged_customer_id = ${p}`,
    );
    expect(merge).toEqual({ id: expect.any(String), actor_kind: 'system', actor_user_id: null });
    expect(
      await rows(
        w,
        sql`SELECT object_id, actor_kind, after FROM audit_logs
        WHERE action = 'customer.merged'`,
      ),
    ).toEqual([
      { object_id: k, actor_kind: 'system', after: { mergedCustomerId: p, mergeId: merge!.id } },
    ]);
    expect(
      await rows(w, sql`SELECT payload FROM outbox_events WHERE event_type = 'customer.merged'`),
    ).toEqual([{ payload: { keptCustomerId: k, mergedCustomerId: p } }]);
    const stored = await rows<{ row: string }>(
      w,
      sql`SELECT row_to_json(a)::text AS row FROM audit_logs a
        UNION ALL SELECT payload::text FROM outbox_events
        UNION ALL SELECT moved::text FROM customer_merges`,
    );
    expect(stored.some((r) => r.row.includes(g))).toBe(false);
    expect(await conflicts(w)).toEqual([]);
    // A system merge (no staff actor) does not break the profile timeline query.
    const timeline = await withTenant(w.tenantId, (tx) =>
      mergeSource.fetch({
        tx,
        keptId: k,
        lineage: customerLineage(sql`${k}::uuid`),
        limit: 10,
        cursorAt: undefined,
        olderThan: () => sql`true`,
      } as unknown as TimelineContext),
    );
    expect(timeline).toEqual([]);
  });

  it.each(Object.keys(BLOCKERS))(
    'records a conflict instead of merging a provisional with %s',
    async (kind) => {
      const w = await world();
      const { g, k, p } = await pair(w);
      await withTenant(w.tenantId, (tx) => BLOCKERS[kind]!(tx, w, p));
      expect(await apply(w, p, g)).toEqual({ outcome: 'conflict', customerId: p });
      expect(await mergedInto(w, p)).toBeNull();
      expect(await conflicts(w)).toEqual([
        { kind: 'global_id', customer_id: p, other_customer_id: k, status: 'open' },
      ]);
      expect(await globalRows(w)).toEqual([{ global_id: g, customer_id: k }]);
    },
  );

  it('merges a provisional holding only an automatic assignee', async () => {
    const w = await world();
    const { g, k, p } = await pair(w);
    await withTenant(w.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind, assigned_by)
        VALUES (${w.tenantId}, ${p}, ${w.userId}, 'sale', NULL)`);
      await tx.execute(sql`INSERT INTO customer_assignee_events (id, tenant_id, customer_id, user_id,
        kind, action, source, actor_user_id, conversation_id)
        SELECT ${uuidv7()}, ${w.tenantId}, ${p}, ${w.userId}, 'sale', 'assigned', 'self_first_reply',
          ${w.userId}, id FROM conversations WHERE customer_id = ${p}`);
    });
    expect(await apply(w, p, g)).toEqual({ outcome: 'merged', customerId: k });
    expect(await mergedInto(w, p)).toBe(k);
  });

  it('records one open conflict between two non-provisional profiles, also on replay', async () => {
    const w = await world();
    const { g, k } = await pair(w);
    const q = await customer(w, false);
    expect(await apply(w, q, g)).toEqual({ outcome: 'conflict', customerId: q });
    expect(await apply(w, q, g)).toEqual({ outcome: 'conflict', customerId: q });
    expect(await conflicts(w)).toEqual([
      { kind: 'global_id', customer_id: q, other_customer_id: k, status: 'open' },
    ]);
    expect(await mergedInto(w, q)).toBeNull();
  });

  it('compares with the profile the UID owner was already merged into', async () => {
    const w = await world();
    const kPrime = await customer(w, false);
    const p = await customer(w);
    await withTenant(w.tenantId, (tx) =>
      applyMerge(tx, { keptId: kPrime, mergedId: p, actor: { kind: 'user', userId: w.userId } }),
    );
    const g = gid();
    expect(await apply(w, p, g)).toEqual({ outcome: 'attached', customerId: kPrime });
    expect(await apply(w, p, g)).toEqual({ outcome: 'same', customerId: kPrime });
    expect(await globalRows(w)).toEqual([{ global_id: g, customer_id: kPrime }]);
  });

  it('refuses a second g for a UID owner without writing anything', async () => {
    const w = await world();
    const p = await customer(w);
    const [g1, g2] = [gid(), gid()];
    await apply(w, p, g1);
    expect(await apply(w, p, g2)).toEqual({ outcome: 'conflict', customerId: p });
    expect(await globalRows(w)).toEqual([{ global_id: g1, customer_id: p }]);
    // No row: the only holder of g1 is p itself and a conflict needs two distinct customers.
    expect(await conflicts(w)).toEqual([]);
  });

  it('keeps the same g independent per tenant', async () => {
    const [a, b] = [await world(), await world()];
    const g = gid();
    const [pa, pb] = [await customer(a), await customer(b)];
    expect(await apply(a, pa, g)).toEqual({ outcome: 'attached', customerId: pa });
    expect(await apply(b, pb, g)).toEqual({ outcome: 'attached', customerId: pb });
    expect(await globalRows(a)).toEqual([{ global_id: g, customer_id: pa }]);
    expect(await globalRows(b)).toEqual([{ global_id: g, customer_id: pb }]);
  });

  it('serializes two transactions attaching one g to two provisional profiles', async () => {
    const w = await world();
    const [p1, p2] = [await customer(w), await customer(w)];
    const g = gid();
    const results = await Promise.all([apply(w, p1, g), apply(w, p2, g)]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['attached', 'merged']);
    const owner = results.find((r) => r.outcome === 'attached')!.customerId;
    expect(results.find((r) => r.outcome === 'merged')!.customerId).toBe(owner);
    expect(await globalRows(w)).toEqual([{ global_id: g, customer_id: owner }]);
    expect(await mergedInto(w, owner === p1 ? p2 : p1)).toBe(owner);
  });

  it('rolls back cleanly when the caller throws after applying', async () => {
    const w = await world();
    const { g, k, p } = await pair(w);
    await expect(
      withTenant(w.tenantId, async (tx) => {
        await applyGlobalId(tx, { globalId: g, accountId: w.accountId, uidOwner: p, audit });
        throw new Error('CALLER_FAILED');
      }),
    ).rejects.toThrow('CALLER_FAILED');
    expect(await mergedInto(w, p)).toBeNull();
    expect(
      await rows(w, sql`SELECT customer_id FROM customer_identities WHERE value = ${`uid-${p}`}`),
    ).toEqual([{ customer_id: p }]);
    expect(await rows(w, sql`SELECT id FROM customer_merges`)).toEqual([]);
    expect(await globalRows(w)).toEqual([{ global_id: g, customer_id: k }]);
  });

  it('isCleanProvisional reads every linked table of a fresh provisional without error', async () => {
    const w = await world();
    const p = await customer(w);
    expect(await withTenant(w.tenantId, (tx) => isCleanProvisional(tx, p))).toBe(true);
  });
});
