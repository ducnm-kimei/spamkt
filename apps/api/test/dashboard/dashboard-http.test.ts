// S5-11b; invariants 1, 2, 7: real HTTP, each dashboard card only with its permission, counted in
// that permission's scope; no private data; a fixed number of statements.
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  alertPageSchema,
  dashboardResponseSchema,
  type DashboardResponse,
  PLAN_FEATURE_INVENTORY,
  revenueReportSchema,
} from '@spamkt/shared';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant, insertSubscription } from '../support/bare-tenant-fixture.js';
import { countStatements } from '../support/count-statements.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { send } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import {
  bindHost,
  call,
  codeOf,
  signedIn,
  startServer,
  type Server,
} from '../support/session-http.js';

let server: Server;
beforeAll(async () => {
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

const MARKER = 'PRIVATE-DASHBOARD-MARKER';
const ZONE = 'Asia/Ho_Chi_Minh';
// Vietnam midnight of today, plus an interval, as a timestamptz.
const vn = (interval: string) =>
  sql`((date_trunc('day', now() AT TIME ZONE ${ZONE}) + ${interval}::interval) AT TIME ZONE ${ZONE})`;

interface Options {
  branches?: number;
  rows?: number;
}

async function fixture({ branches: branchCount = 2, rows = 1 }: Options = {}) {
  const tenantId = await createTestTenant(`Dashboard ${uuidv7()}`);
  const host = `dashboard-${uuidv7()}.spa.localhost`;
  bindHost(host, tenantId);
  const [owner, manager, tech, denied] = await Promise.all(
    ['Owner', 'Manager', 'Tech', 'Custom'].map((n) => signedIn(tenantId, n)),
  );
  const branchIds = Array.from({ length: branchCount }, () => uuidv7());
  const [a, b] = branchIds as [string, string];
  const service = uuidv7();
  await withTenant(tenantId, async (tx) => {
    const roles = await seedSystemRoles(tx, tenantId);
    for (const [i, id] of branchIds.entries())
      await tx.execute(
        sql`INSERT INTO branches(id,tenant_id,name) VALUES (${id},${tenantId},${`Branch ${i}`})`,
      );
    const none = uuidv7();
    await tx.execute(sql`INSERT INTO roles(id,tenant_id,name) VALUES (${none},${tenantId},'None')`);
    for (const [who, role, branch] of [
      [owner!, roles.owner, null],
      [manager!, roles.manager, a],
      [tech!, roles.technician, a],
      [denied!, none, null],
    ] as const)
      await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
        VALUES (${uuidv7()},${tenantId},${who.userId},${role},${branch})`);
    await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes)
      VALUES (${service},${tenantId},'Treatment',30)`);
    for (const [branch, who] of [
      [a, tech!],
      [b, owner!],
    ] as const) {
      await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
        VALUES (${tenantId},${branch},${service})`);
      await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
        VALUES (${tenantId},${branch},${who.userId})`);
      await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
        VALUES (${tenantId},${branch},${who.userId},${service})`);
    }
    const customerAt = async (createdAt: ReturnType<typeof vn> | null) => {
      const id = uuidv7();
      await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name,created_at)
        VALUES (${id},${tenantId},'manual',${MARKER},${createdAt ?? sql`now()`})`);
      return id;
    };
    const ca = await customerAt(null);
    const merged = await customerAt(null);
    await tx.execute(
      sql`UPDATE customers SET merged_into_id = ${ca}, merged_at = now() WHERE id = ${merged}`,
    );
    await customerAt(vn('-10 days'));
    const cb = await customerAt(null);
    for (let i = 1; i < rows; i++) await customerAt(null);
    // Channel accounts: A needs a QR, B was taken over.
    for (const [branch, state] of [
      [a, 'blocked'],
      [b, 'taken_over'],
    ] as const) {
      const account = await createChannelAccount(
        tx,
        { tenantId, branchId: branch, kind: 'zalo_personal', createdBy: owner!.userId },
        1,
      );
      if (!account.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
      await tx.execute(
        sql`UPDATE channel_accounts SET session_state = ${state} WHERE id = ${account.id}`,
      );
      // Conversations awaiting a reply: one fresh, one three days old (past any threshold).
      for (const since of ['0 seconds', '-3 days']) {
        const id = uuidv7();
        const customer = branch === a ? ca : cb;
        await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status_at, last_message_at, awaiting_reply_since)
          VALUES (${id}, ${tenantId}, ${branch}, ${account.id}, ${customer}, 'user', ${id}, now(), now(),
          now() + ${since}::interval)`);
      }
    }
    const appointment = async (
      branch: string,
      who: string,
      status: string,
      start: ReturnType<typeof vn>,
      customer: string,
      acked = true,
    ) =>
      tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,
        performer_user_id,status,source,created_by,starts_at,ends_at,blocked_until,customer_note,performer_ack_at,performer_ack_by)
        VALUES (${uuidv7()},${tenantId},${customer},${branch},${service},${who},${status},'staff',
        ${owner!.userId},${start},${start} + interval '30 minutes',${start} + interval '30 minutes',${MARKER},
        ${acked ? sql`now()` : null},${acked ? who : null})`);
    // Today 00:00 and 23:59 (Vietnam), tomorrow 23:59, the day after at 00:00. All acknowledged, so
    // the 2-hour "unacknowledged" card is 0 whatever the clock says; its cases have their own test.
    await appointment(a, tech!.userId, 'confirmed', vn('0 minutes'), ca);
    await appointment(b, owner!.userId, 'confirmed', vn('23 hours 59 minutes'), cb);
    await appointment(a, tech!.userId, 'confirmed', vn('1 day 23 hours 59 minutes'), ca);
    await appointment(a, tech!.userId, 'confirmed', vn('2 days'), ca);
    await appointment(a, tech!.userId, 'pending', vn('1 day 12 hours'), ca);
    await appointment(b, owner!.userId, 'pending', vn('1 day 14 hours'), cb);
    // Pending time off: one per branch.
    for (const [branch, who] of [
      [a, tech!],
      [b, owner!],
    ] as const)
      await tx.execute(sql`INSERT INTO time_off_requests(id,tenant_id,branch_id,user_id,starts_at,ends_at,requested_by)
        VALUES (${uuidv7()},${tenantId},${branch},${who.userId},now() + interval '5 days',
        now() + interval '5 days 1 hour',${who.userId})`);
  });
  const get = (token = owner!.token) => call(server, 'GET', host, '/dashboard', token);
  const parsed = async (token?: string): Promise<DashboardResponse> => {
    const reply = await get(token);
    expect(reply.status, reply.text).toBe(200);
    return dashboardResponseSchema.parse(JSON.parse(reply.text));
  };
  /** `at` is an interval from now, or an exact start. */
  const addAppointment = (branch: string, who: string, at: string | SQL, status = 'confirmed') =>
    withTenant(tenantId, async (tx) => {
      const [customer] = (
        await tx.execute<{ id: string }>(
          // S15-06 (ADR 0003 M6): a customer of the branch through its conversation there.
          sql`SELECT customer_id AS id FROM conversations
            WHERE branch_id = ${branch} AND customer_id IS NOT NULL LIMIT 1`,
        )
      ).rows;
      const start = typeof at === 'string' ? sql`now() + ${at}::interval` : at;
      await tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,
        performer_user_id,status,source,created_by,starts_at,ends_at,blocked_until)
        SELECT ${uuidv7()},${tenantId},${customer!.id},${branch},${service},${who},${status},'staff',
        ${owner!.userId},${start},${start} + interval '30 minutes',${start} + interval '30 minutes'`);
    });
  return {
    tenantId,
    host,
    branchA: a,
    branchB: b,
    addAppointment,
    get,
    parsed,
    owner: owner!,
    manager: manager!,
    tech: tech!,
    denied: denied!,
  };
}

const CARD_KEYS = [
  'affectedAppointments',
  'appointmentsPending',
  'appointmentsToday',
  'autoPausedCampaigns',
  'campaignBookings',
  'newCustomers7d',
  'revenueToday',
  'timeOffPending',
  'unacknowledged',
  'unansweredChats',
  'zaloAlerts',
];

describe('dashboard HTTP', () => {
  it('inventory: shares live list counts and respects manage-only branch and view-only all scopes', async () => {
    const f = await fixture();
    const planId = await createTestPlan(3, 10, { features: [PLAN_FEATURE_INVENTORY] });
    await insertSubscription(f.tenantId, { planId, branchQuota: 3, userQuota: 10 });
    const [scoped, reader, sale] = await Promise.all(
      ['Stock manager', 'Stock reader', 'Sale'].map((name) => signedIn(f.tenantId, name)),
    );
    const productId = uuidv7();
    const warehouses = [uuidv7(), uuidv7(), uuidv7()];
    const today = await withTenant(f.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
        VALUES (${productId},${f.tenantId},'P','Alert product','consumable','ea',${f.owner.userId})`);
      for (const [index, branch] of [f.branchA, f.branchB, null].entries())
        await tx.execute(sql`INSERT INTO warehouses (id,tenant_id,branch_id,name)
          VALUES (${warehouses[index]},${f.tenantId},${branch},${`W${index}`})`);
      for (const [actor, permission, branch] of [
        [scoped!, 'inventory.manage', f.branchA],
        [reader!, 'inventory.view', null],
      ] as const) {
        const role = uuidv7();
        await tx.execute(
          sql`INSERT INTO roles (id,tenant_id,name) VALUES (${role},${f.tenantId},${permission})`,
        );
        await tx.execute(sql`INSERT INTO role_permissions (tenant_id,role_id,permission_key,scope)
          VALUES (${f.tenantId},${role},${permission},${branch ? 'branch' : 'all'})`);
        await tx.execute(sql`INSERT INTO user_branch_roles (id,tenant_id,user_id,role_id,branch_id)
          VALUES (${uuidv7()},${f.tenantId},${actor.userId},${role},${branch})`);
      }
      await tx.execute(sql`INSERT INTO user_branch_roles (id,tenant_id,user_id,role_id,branch_id)
        SELECT ${uuidv7()},${f.tenantId},${sale!.userId},id,${f.branchA} FROM roles WHERE system_key = 'sale'`);
      return (
        await tx.execute<{ day: string }>(sql`SELECT
        (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS day`)
      ).rows[0]!.day;
    });
    await asOwnerTenant(f.tenantId, async (c) => {
      for (const warehouse of warehouses)
        await c.query(
          `INSERT INTO stock_min_levels (tenant_id,warehouse_id,product_id,min_quantity,updated_by)
          VALUES ($1,$2,$3,2,$4)`,
          [f.tenantId, warehouse, productId, f.owner.userId],
        );
    });
    for (const warehouseId of warehouses) {
      const reply = await send(
        server.port,
        'POST',
        `${f.host}:${server.port}`,
        '/inventory/documents',
        {
          lines: [
            ['authorization', `Bearer ${f.owner.token}`],
            ['Idempotency-Key', uuidv7()],
          ],
          body: JSON.stringify({
            kind: 'receipt',
            warehouseId,
            lines: [
              {
                productId,
                enteredUnit: 'ea',
                enteredQuantity: '1',
                lotCode: 'ALERT',
                expiryDate: today,
              },
            ],
          }),
        },
      );
      expect(reply.status, reply.text).toBe(201);
    }
    for (const [actor, expected] of [
      [f.owner, 3],
      [reader!, 3],
      [scoped!, 1],
    ] as const) {
      const alerts = await call(server, 'GET', f.host, '/inventory/alerts', actor.token);
      expect(alerts.status, alerts.text).toBe(200);
      const { counts } = alertPageSchema.parse(JSON.parse(alerts.text));
      expect((await f.parsed(actor.token)).cards.inventory).toEqual({
        lowStock: counts.lowStock,
        expiring: counts.expiring,
      });
      expect(counts.lowStock).toBe(expected);
      expect(counts.expiring).toBe(expected);
    }
    await withTenant(f.tenantId, async (tx) => {
      const role = uuidv7();
      await tx.execute(
        sql`INSERT INTO roles (id,tenant_id,name) VALUES (${role},${f.tenantId},'Inventory view B')`,
      );
      await tx.execute(sql`INSERT INTO role_permissions (tenant_id,role_id,permission_key,scope)
        VALUES (${f.tenantId},${role},'inventory.view','branch')`);
      await tx.execute(sql`INSERT INTO user_branch_roles (id,tenant_id,user_id,role_id,branch_id)
        VALUES (${uuidv7()},${f.tenantId},${scoped!.userId},${role},${f.branchB})`);
    });
    expect((await f.parsed(scoped!.token)).cards.inventory).toEqual({ lowStock: 2, expiring: 2 });
    for (const actor of [sale!, f.tech])
      expect((await f.parsed(actor.token)).cards).not.toHaveProperty('inventory');
  });

  it('inventory: is absent when the tenant has no inventory plan', async () => {
    const f = await fixture();
    expect((await f.parsed()).cards).not.toHaveProperty('inventory');
    const planId = await createTestPlan(3, 10, { features: [] });
    await insertSubscription(f.tenantId, { planId, branchQuota: 3, userQuota: 10 });
    expect((await f.parsed()).cards).not.toHaveProperty('inventory');
  });

  it('owner: all cards, numbers match the fixture, no private data, other tenants do not count', async () => {
    const f = await fixture();
    await fixture(); // Another tenant with identical data must not change the numbers.
    const reply = await f.get();
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.text).not.toContain(MARKER);
    const { cards } = dashboardResponseSchema.parse(JSON.parse(reply.text));
    expect(Object.keys(cards).sort()).toEqual(CARD_KEYS);
    expect(cards).toMatchObject({
      appointmentsToday: 2,
      appointmentsPending: 2,
      timeOffPending: 2,
      newCustomers7d: 2, // the merged and the 10-day-old customers do not count
      zaloAlerts: 2,
      unacknowledged: 0,
      affectedAppointments: { capped: false },
      campaignBookings: { bookings: 0, completed: 0 },
      revenueToday: 0,
    });
    expect(cards.unansweredChats).toMatchObject({ awaiting: 4, overdueSla: 2 });
  });

  it('manager of branch A: only branch A is counted (customers: the whole tenant)', async () => {
    const f = await fixture();
    const { cards } = await f.parsed(f.manager.token);
    expect(cards).toMatchObject({
      appointmentsToday: 1,
      appointmentsPending: 1,
      timeOffPending: 1,
      newCustomers7d: 2, // S15-06a (ADR 0003 M6): Quản lý holds customer.view at all
      zaloAlerts: 1,
      unacknowledged: 0,
    });
    expect(cards.unansweredChats).toMatchObject({ awaiting: 2, overdueSla: 1 });
  });

  it('technician (own scope): only own appointments; cards without permission have no key', async () => {
    const f = await fixture();
    const { cards } = await f.parsed(f.tech.token);
    expect(cards).toMatchObject({ appointmentsToday: 1, unacknowledged: 0 });
    for (const key of [
      'appointmentsPending',
      'timeOffPending',
      'zaloAlerts',
      'affectedAppointments',
      'revenueToday',
    ])
      expect(cards).not.toHaveProperty(key);
  });

  it("unacknowledged: only the caller's own confirmed appointments starting within 2 hours", async () => {
    const f = await fixture();
    await f.addAppointment(f.branchB, f.owner.userId, '30 minutes'); // counts
    await f.addAppointment(f.branchB, f.owner.userId, '3 hours'); // too far
    await f.addAppointment(f.branchA, f.tech.userId, '45 minutes'); // another performer
    expect((await f.parsed()).cards.unacknowledged).toBe(1);
    expect((await f.parsed(f.tech.token)).cards.unacknowledged).toBe(1);
    expect((await f.parsed(f.manager.token)).cards.unacknowledged).toBe(0);
  });

  it('approval cards need appointment.view and appointment.approve, counted in both scopes', async () => {
    const f = await fixture();
    const grant = (user: string, perms: [string, string][], branch: string) =>
      withTenant(f.tenantId, async (tx) => {
        const role = uuidv7();
        await tx.execute(
          sql`INSERT INTO roles(id,tenant_id,name) VALUES (${role},${f.tenantId},${`R ${role}`})`,
        );
        for (const [key, scope] of perms)
          await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
            VALUES (${f.tenantId},${role},${key},${scope})`);
        await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
          VALUES (${uuidv7()},${f.tenantId},${user},${role},${branch})`);
      });
    // Approve on A and B, view only on A: counts only branch A (one pending in each).
    const partial = await signedIn(f.tenantId, 'Partial');
    await grant(
      partial.userId,
      [
        ['appointment.view', 'branch'],
        ['appointment.approve', 'branch'],
      ],
      f.branchA,
    );
    await grant(partial.userId, [['appointment.approve', 'branch']], f.branchB);
    const { cards } = await f.parsed(partial.token);
    expect(cards.appointmentsPending).toBe(1);
    expect(cards.affectedAppointments?.count).toBe(
      (await f.parsed(f.manager.token)).cards.affectedAppointments?.count,
    );
    // Approve without view: both cards are absent.
    const blind = await signedIn(f.tenantId, 'Blind');
    await grant(blind.userId, [['appointment.approve', 'branch']], f.branchA);
    const blindCards = (await f.parsed(blind.token)).cards;
    expect(blindCards).not.toHaveProperty('appointmentsPending');
    expect(blindCards).not.toHaveProperty('affectedAppointments');
  });

  it('appointmentsPending: a request from before today is not counted', async () => {
    const f = await fixture(); // one future pending per branch
    await f.addAppointment(f.branchA, f.tech.userId, vn('-1 minute'), 'pending');
    expect((await f.parsed()).cards.appointmentsPending).toBe(2);
    expect((await f.parsed(f.manager.token)).cards.appointmentsPending).toBe(1);
    await f.addAppointment(f.branchA, f.tech.userId, vn('1 minute'), 'pending'); // today counts
    expect((await f.parsed(f.manager.token)).cards.appointmentsPending).toBe(2);
  });

  it('autoPausedCampaigns: counts auto_paused campaigns in the view scope; absent without campaign permission', async () => {
    const f = await fixture();
    const other = await fixture(); // its auto_paused campaign must never be counted here
    const addCampaign = (t: typeof f, branch: string, status: string) =>
      withTenant(t.tenantId, async (tx) => {
        const owner = t.owner.userId;
        const account = await createChannelAccount(
          tx,
          { tenantId: t.tenantId, branchId: branch, kind: 'zalo_personal', createdBy: owner },
          100,
        );
        if (!account.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
        const [segment, id] = [uuidv7(), uuidv7()];
        await tx.execute(sql`INSERT INTO segments (id, tenant_id, branch_id, name, filter,
            filter_version, created_by)
          VALUES (${segment}, ${t.tenantId}, ${branch}, ${`S-${segment}`}, '{}'::jsonb, 1, ${owner})`);
        await tx.execute(sql`INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id,
            name, segment_id, template, created_by)
          VALUES (${id}, ${t.tenantId}, ${branch}, ${account.id}, 'N', ${segment}, 'Hello', ${owner})`);
        await tx.execute(sql`UPDATE campaigns SET status = ${status}::text,
            starts_at = now() + interval '1 day', filter_snapshot = '{}'::jsonb, filter_version = 1,
            rules_snapshot = '{}'::jsonb, approved_by = ${owner}, approved_at = now(),
            pause_reason = CASE ${status}::text WHEN 'auto_paused' THEN 'error_rate'
              WHEN 'paused' THEN 'manual' END,
            paused_at = CASE WHEN ${status}::text IN ('paused', 'auto_paused') THEN now() END
          WHERE id = ${id}`);
      });
    await addCampaign(f, f.branchA, 'auto_paused');
    await addCampaign(f, f.branchA, 'auto_paused');
    await addCampaign(f, f.branchB, 'auto_paused');
    await addCampaign(f, f.branchB, 'paused'); // another status: not counted
    await addCampaign(other, other.branchA, 'auto_paused');
    await addCampaign(other, other.branchA, 'auto_paused');
    await addCampaign(other, other.branchA, 'auto_paused');
    await addCampaign(other, other.branchA, 'auto_paused');
    expect((await f.parsed()).cards.autoPausedCampaigns).toBe(3);

    const scoped = await signedIn(f.tenantId, 'Q3');
    await withTenant(f.tenantId, async (tx) => {
      const role = uuidv7();
      await tx.execute(
        sql`INSERT INTO roles(id,tenant_id,name) VALUES (${role},${f.tenantId},${`R ${role}`})`,
      );
      await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
        VALUES (${f.tenantId},${role},'campaign.create','branch')`);
      await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
        VALUES (${uuidv7()},${f.tenantId},${scoped.userId},${role},${f.branchA})`);
    });
    expect((await f.parsed(scoped.token)).cards.autoPausedCampaigns).toBe(2);

    const chatOnly = await signedIn(f.tenantId, 'ChatOnly');
    await withTenant(f.tenantId, async (tx) => {
      const role = uuidv7();
      await tx.execute(
        sql`INSERT INTO roles(id,tenant_id,name) VALUES (${role},${f.tenantId},${`R ${role}`})`,
      );
      await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
        VALUES (${f.tenantId},${role},'chat.view','all')`);
      await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
        VALUES (${uuidv7()},${f.tenantId},${chatOnly.userId},${role},NULL)`);
    });
    expect((await f.parsed(chatOnly.token)).cards).not.toHaveProperty('autoPausedCampaigns');
  });

  it('campaignBookings: scopes campaigns to branch A and seven Vietnam days; absent without campaign access', async () => {
    const f = await fixture();
    const other = await fixture();
    const seed = (t: typeof f, branch: string, days: string[]) =>
      asOwnerTenant(t.tenantId, async (client) => {
        // Historical booking-link columns are only writable by the fixture owner.
        const dialect = new PgDialect();
        const execute = <T extends Record<string, unknown>>(statement: SQL) => {
          const query = dialect.sqlToQuery(statement);
          return client.query<T>(query.sql, query.params);
        };
        const { rows } = await execute<{
          account: string;
          service: string;
          performer: string;
        }>(sql`
          SELECT c.channel_account_id AS account, bs.service_id AS service, bp.user_id AS performer
          FROM conversations c JOIN branch_services bs ON bs.branch_id = c.branch_id
          JOIN branch_performers bp ON bp.branch_id = c.branch_id WHERE c.branch_id = ${branch} LIMIT 1`);
        const { account, service, performer } = rows[0]!;
        const [segment, campaign] = [uuidv7(), uuidv7()];
        await execute(sql`INSERT INTO segments(id,tenant_id,branch_id,name,filter,filter_version,created_by)
          VALUES (${segment},${t.tenantId},${branch},'S','{}'::jsonb,1,${t.owner.userId})`);
        await execute(sql`INSERT INTO campaigns(id,tenant_id,branch_id,channel_account_id,name,segment_id,template,created_by)
          VALUES (${campaign},${t.tenantId},${branch},${account},'C',${segment},'Hello',${t.owner.userId})`);
        for (const [i, day] of days.entries()) {
          const [customer, conversation, link] = [uuidv7(), uuidv7(), uuidv7()];
          const created = vn(day);
          const sent = sql`${created} - interval '1 minute'`;
          const expires = sql`(${sent}) + interval '7 days'`;
          await execute(sql`INSERT INTO customers(id,tenant_id,source)
            VALUES (${customer},${t.tenantId},'manual')`);
          await execute(sql`INSERT INTO conversations(id,tenant_id,branch_id,channel_account_id,customer_id,
            thread_type,thread_id,status_at,last_message_at)
            VALUES (${conversation},${t.tenantId},${branch},${account},${customer},'user',${conversation},now(),now())`);
          await execute(sql`INSERT INTO campaign_recipients(id,tenant_id,campaign_id,channel_account_id,
            customer_id,conversation_id,status,queued_at,decided_at,message_id,message_sent_at)
            VALUES (${uuidv7()},${t.tenantId},${campaign},${account},${customer},${conversation},
              'sent',${sent},${sent},${uuidv7()},${sent})`);
          await execute(sql`INSERT INTO booking_links(id,tenant_id,customer_id,branch_id,conversation_id,
            purpose,token_digest,expires_at,created_by,campaign_id,created_at)
            VALUES (${link},${t.tenantId},${customer},${branch},${conversation},'booking',
              sha256(convert_to(random()::text,'UTF8')),${expires},${t.owner.userId},${campaign},${sent})`);
          await execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,
            performer_user_id,starts_at,ends_at,blocked_until,status,source,booking_link_id,
            consent_text_version,consented_at,created_at)
            VALUES (${uuidv7()},${t.tenantId},${customer},${branch},${service},${performer},
              now()+interval '1 day',now()+interval '1 day 1 hour',now()+interval '1 day 1 hour',
              ${i === 0 ? 'completed' : 'cancelled'},'booking_link',${link},'v1',now(),${created})`);
        }
      });
    await seed(f, f.branchA, ['-6 days', '0 days', '-7 days', '1 day']);
    await seed(f, f.branchB, ['0 days', '0 days', '0 days']);
    await seed(other, other.branchA, ['0 days']);
    expect((await f.parsed()).cards.campaignBookings).toEqual({ bookings: 5, completed: 2 });
    for (const [name, permission, branch] of [
      ['Creator', 'campaign.create', f.branchA],
      ['Approver', 'campaign.approve', f.branchA],
      ['ChatOnly', 'chat.view', null],
      ['ReportOnly', 'report.view', null],
    ] as const) {
      const actor = await signedIn(f.tenantId, name);
      await withTenant(f.tenantId, async (tx) => {
        const role = uuidv7();
        await tx.execute(
          sql`INSERT INTO roles(id,tenant_id,name) VALUES (${role},${f.tenantId},${name})`,
        );
        await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
          VALUES (${f.tenantId},${role},${permission},${branch === null ? 'all' : 'branch'})`);
        await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
          VALUES (${uuidv7()},${f.tenantId},${actor.userId},${role},${branch})`);
      });
      const { cards } = await f.parsed(actor.token);
      if (branch) expect(cards.campaignBookings).toEqual({ bookings: 2, completed: 1 });
      else expect(cards).not.toHaveProperty('campaignBookings');
    }
  });

  it('a user with none of the permissions gets 200 and no cards; no token gets 401', async () => {
    const f = await fixture();
    const reply = await f.get(f.denied.token);
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.text)).toMatchObject({ cards: {} });
    expect(codeOf(await call(server, 'GET', f.host, '/dashboard'))).toMatch(/^401/);
  });

  it('a permission revoked now removes the card on the next call with the same token', async () => {
    const f = await fixture();
    expect(await f.parsed(f.manager.token)).toMatchObject({ cards: { zaloAlerts: 1 } });
    await withTenant(f.tenantId, (tx) =>
      tx.execute(
        sql`DELETE FROM role_permissions WHERE permission_key = 'channel.view' AND role_id IN (SELECT id FROM roles WHERE system_key IS DISTINCT FROM 'owner')`,
      ),
    );
    const { cards } = await f.parsed(f.manager.token);
    expect(cards).not.toHaveProperty('zaloAlerts');
    expect(cards).toHaveProperty('appointmentsToday');
  });

  it('SLA off: slaMinutes null and nothing overdue', async () => {
    const f = await fixture();
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`UPDATE tenants SET settings = '{"inbox":{"slaMinutes":null}}'::jsonb`),
    );
    expect((await f.parsed()).cards.unansweredChats).toEqual({
      awaiting: 4,
      overdueSla: 0,
      slaMinutes: null,
    });
  });

  it('empty tenant: permitted cards are 0, not absent', async () => {
    const tenantId = await createTestTenant(`Dashboard empty ${uuidv7()}`);
    const host = `dashboard-empty-${uuidv7()}.spa.localhost`;
    bindHost(host, tenantId);
    const owner = await signedIn(tenantId, 'Owner');
    await withTenant(tenantId, async (tx) => {
      const roles = await seedSystemRoles(tx, tenantId);
      await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
        VALUES (${uuidv7()},${tenantId},${owner.userId},${roles.owner},NULL)`);
    });
    const reply = await call(server, 'GET', host, '/dashboard', owner.token);
    const { cards } = dashboardResponseSchema.parse(JSON.parse(reply.text));
    expect(cards).toMatchObject({
      appointmentsToday: 0,
      appointmentsPending: 0,
      timeOffPending: 0,
      newCustomers7d: 0,
      zaloAlerts: 0,
      unacknowledged: 0,
      autoPausedCampaigns: 0,
      campaignBookings: { bookings: 0, completed: 0 },
      affectedAppointments: { count: 0, capped: false },
      revenueToday: 0,
    });
    expect(cards.unansweredChats).toMatchObject({ awaiting: 0, overdueSla: 0 });
  });

  it('runs the same number of statements for 1 branch/few rows and 5 branches/many rows', async () => {
    const small = await fixture({ branches: 2, rows: 1 });
    const large = await fixture({ branches: 5, rows: 50 });
    const pattern = /./;
    const run = (f: typeof small) =>
      countStatements(pattern, async () => {
        expect((await f.get()).status).toBe(200);
      });
    await run(small); // warm up (sessions, caches)
    expect(await run(large)).toBe(await run(small));
  });
});

// S20-02b; invariants 1, 2: money collected today, only with customer.payment, in the report.view
// branches when the caller has them, else in the scope of customer.payment.
describe('dashboard revenueToday', () => {
  it('counts today in the scope of the caller, matches the revenue report, follows grants', async () => {
    const f = await fixture();
    const other = await fixture(); // Money of another tenant never counts.
    const [sale, cashier, reporter] = await Promise.all(
      ['Sale', 'Cashier B', 'Reporter'].map((name) => signedIn(f.tenantId, name)),
    );
    const [x, y, z] = [uuidv7(), uuidv7(), uuidv7()];
    const today = await withTenant(f.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
        SELECT ${uuidv7()},${f.tenantId},${sale!.userId},id,${f.branchA} FROM roles
        WHERE system_key = 'sale'`);
      for (const [who, permission, scope, branch] of [
        [cashier!, 'customer.payment', 'branch', f.branchB],
        [reporter!, 'report.view', 'all', null],
      ] as const) {
        const role = uuidv7();
        await tx.execute(
          sql`INSERT INTO roles(id,tenant_id,name) VALUES (${role},${f.tenantId},${permission})`,
        );
        await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
          VALUES (${f.tenantId},${role},${permission},${scope})`);
        await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
          VALUES (${uuidv7()},${f.tenantId},${who.userId},${role},${branch})`);
      }
      for (const id of [x, y, z])
        await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
          VALUES (${id},${f.tenantId},'manual',${MARKER})`);
      await tx.execute(
        sql`UPDATE customers SET merged_into_id = ${x}, merged_at = now() WHERE id = ${z}`,
      );
      await tx.execute(sql`INSERT INTO customer_assignees(tenant_id,customer_id,user_id,kind)
        VALUES (${f.tenantId},${x},${sale!.userId},'sale')`);
      return (
        await tx.execute<{ day: string }>(sql`SELECT
        (clock_timestamp() AT TIME ZONE ${ZONE})::date::text AS day`)
      ).rows[0]!.day;
    });
    const at = (offsetDays: number, time: string) =>
      `${new Date(Date.parse(`${today}T00:00:00Z`) + offsetDays * 86_400_000)
        .toISOString()
        .slice(0, 10)}T${time}+07:00`;
    const payment = async (
      t: typeof f,
      branch: string,
      customer: string,
      amount: number,
      createdAt: string,
      reverses: string | null = null,
    ) => {
      const id = uuidv7();
      await asOwnerTenant(t.tenantId, (client) =>
        client.query(
          `INSERT INTO customer_payments
            (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind,
             reverses_payment_id, reason, actor_user_id, created_at)
           VALUES ($1, $2, $3, $4, $5, 'cash', $6, $7, $8, $9, $10::timestamptz)`,
          [
            id,
            t.tenantId,
            customer,
            branch,
            amount,
            reverses ? 'reversal' : 'payment',
            reverses,
            reverses ? 'Reverse' : null,
            t.owner.userId,
            createdAt,
          ],
        ),
      );
      return id;
    };
    await payment(f, f.branchA, x, 500_000, at(0, '00:00:01'));
    await payment(f, f.branchB, y, 300_000, at(0, '00:00:01'));
    await payment(f, f.branchA, z, 70_000, at(0, '00:00:01'));
    await payment(f, f.branchB, y, 1_000, at(0, '00:00:00'));
    await payment(f, f.branchB, x, 20_000, at(0, '00:00:01'));
    const p6 = await payment(f, f.branchA, x, 1_000_000, at(-1, '23:59:59.999'));
    await payment(f, f.branchA, x, 2_000_000, at(1, '00:00:00'));
    const otherCustomer = uuidv7();
    await withTenant(other.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
        VALUES (${otherCustomer},${other.tenantId},'manual',${MARKER})`),
    );
    await payment(other, other.branchA, otherCustomer, 999_000, at(0, '00:00:01'));

    const revenue = async (token: string) => (await f.parsed(token)).cards.revenueToday;
    const reportTotal = async (token: string) => {
      const reply = await call(
        server,
        'GET',
        f.host,
        `/reports/revenue?from=${today}&to=${today}`,
        token,
      );
      expect(reply.status, reply.text).toBe(200);
      return revenueReportSchema.parse(JSON.parse(reply.text)).totalVnd;
    };
    for (const [token, expected] of [
      [f.owner.token, 891_000],
      [f.manager.token, 570_000],
    ] as const) {
      expect(await revenue(token)).toBe(expected);
      expect(await reportTotal(token)).toBe(expected);
    }
    expect(await revenue(sale!.token)).toBe(590_000); // assigned X, including merged Z
    expect(await revenue(cashier!.token)).toBe(321_000);
    for (const actor of [reporter!, f.tech, f.denied])
      expect((await f.parsed(actor.token)).cards).not.toHaveProperty('revenueToday');

    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions WHERE permission_key = 'customer.payment'
        AND role_id = (SELECT id FROM roles WHERE system_key = 'sale')`),
    );
    expect((await f.parsed(sale!.token)).cards).not.toHaveProperty('revenueToday');

    await payment(f, f.branchA, x, 1_000_000, at(0, '00:00:01'), p6);
    expect(await revenue(f.owner.token)).toBe(-109_000);
  });
});
