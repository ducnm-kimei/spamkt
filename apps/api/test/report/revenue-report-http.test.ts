// S19-05a; invariants 1, 2, 7: real HTTP, scopes, RLS and numbers of the revenue report.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  periodRevenueVnd,
  REVENUE_REPORT_TIME_ZONE,
  revenueReportSchema,
  type RevenueReport,
  vndFromText,
} from '@spamkt/shared';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';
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

const DAY_MS = 86_400_000;
const minusDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) - n * DAY_MS).toISOString().slice(0, 10);

interface PaymentInput {
  branchId: string;
  amountVnd: number;
  createdAt: string;
  actorUserId: string;
  kind?: 'payment' | 'reversal';
  reversesPaymentId?: string | null;
  reason?: string;
  customerId?: string;
  method?: 'cash' | 'transfer' | 'card';
}

async function fixture() {
  const tenantId = await createTestTenant(`Revenue report ${uuidv7()}`);
  const host = `revenue-report-${uuidv7()}.spa.localhost`;
  bindHost(host, tenantId);
  const [owner, manager, sale, denied] = await Promise.all(
    ['Owner', 'Manager', 'Sale', 'Custom'].map((name) => signedIn(tenantId, name)),
  );
  const [a, b, customerId] = [uuidv7(), uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    const roles = await seedSystemRoles(tx, tenantId);
    await tx.execute(sql`INSERT INTO branches(id,tenant_id,name)
      VALUES (${a},${tenantId},'Branch A'),(${b},${tenantId},'Branch B')`);
    const noReports = uuidv7();
    await tx.execute(
      sql`INSERT INTO roles(id,tenant_id,name) VALUES (${noReports},${tenantId},'No reports')`,
    );
    for (const [who, role, branch] of [
      [owner!, roles.owner, null],
      [manager!, roles.manager, a],
      [sale!, roles.sale, a],
      [denied!, noReports, null],
    ] as const) {
      await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
        VALUES (${uuidv7()},${tenantId},${who.userId},${role},${branch})`);
    }
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${customerId},${tenantId},'manual','PRIVATE-CUSTOMER-MARKER')`);
  });
  const payment = async (input: PaymentInput): Promise<string> => {
    const id = uuidv7();
    const kind = input.kind ?? 'payment';
    const reverses = kind === 'reversal' ? (input.reversesPaymentId ?? null) : null;
    const reason = kind === 'reversal' ? (input.reason ?? 'Reverse') : null;
    await asOwnerTenant(tenantId, (client) =>
      client.query(
        `INSERT INTO customer_payments
          (id, tenant_id, customer_id, order_id, branch_id, amount_vnd, method, kind,
           reverses_payment_id, reason, actor_user_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz)`,
        [
          id,
          tenantId,
          input.customerId ?? customerId,
          null,
          input.branchId,
          input.amountVnd,
          input.method ?? 'cash',
          kind,
          reverses,
          reason,
          input.actorUserId,
          input.createdAt,
        ],
      ),
    );
    return id;
  };
  const get = (token = owner!.token, query = '') =>
    call(
      server,
      'GET',
      host,
      query === '' ? '/reports/revenue' : `/reports/revenue?${query}`,
      token,
    );
  const parsed = async (token = owner!.token, query = ''): Promise<RevenueReport> => {
    const reply = await get(token, query);
    expect(reply.status, reply.text).toBe(200);
    return revenueReportSchema.parse(JSON.parse(reply.text));
  };
  const [ownerIn, managerIn, saleIn, deniedIn] = [owner!, manager!, sale!, denied!];
  return {
    tenantId,
    host,
    a,
    b,
    customerId,
    owner: ownerIn,
    manager: managerIn,
    sale: saleIn,
    denied: deniedIn,
    payment,
    get,
    parsed,
  };
}

const RANGE = 'from=2026-12-10&to=2026-12-12';

describe('revenue report HTTP', () => {
  it('owner sees both branches and original collectors; numbers match the ledger; no marker', async () => {
    const f = await fixture();
    await f.payment({
      branchId: f.a,
      amountVnd: 1_000,
      createdAt: '2026-12-10T16:59:59.999999Z',
      actorUserId: f.owner.userId,
    });
    await f.payment({
      branchId: f.a,
      amountVnd: 2_000,
      createdAt: '2026-12-10T17:00:00.000000Z',
      actorUserId: f.owner.userId,
    });
    await f.payment({
      branchId: f.b,
      amountVnd: 4_000,
      createdAt: '2026-12-11T16:59:59.999999Z',
      actorUserId: f.manager.userId,
    });
    await f.payment({
      branchId: f.b,
      amountVnd: 8_000,
      createdAt: '2026-12-11T17:00:00.000000Z',
      actorUserId: f.manager.userId,
    });
    const original = await f.payment({
      branchId: f.a,
      amountVnd: 120_000,
      createdAt: '2026-12-11T10:00:00.000000Z',
      actorUserId: f.owner.userId,
    });
    await f.payment({
      branchId: f.a,
      amountVnd: 120_000,
      createdAt: '2026-12-12T10:00:00.000000Z',
      actorUserId: f.manager.userId,
      kind: 'reversal',
      reversesPaymentId: original,
      reason: 'Wrong amount',
    });
    const reply = await f.get(f.owner.token, RANGE);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.text).not.toContain('PRIVATE-CUSTOMER-MARKER');
    const report = revenueReportSchema.parse(JSON.parse(reply.text));
    expect(report).toMatchObject({
      from: '2026-12-10',
      to: '2026-12-12',
      timeZone: REVENUE_REPORT_TIME_ZONE,
      totalVnd: 15_000,
      byBranch: [
        { branchId: f.a, branchName: 'Branch A', netVnd: 3_000 },
        { branchId: f.b, branchName: 'Branch B', netVnd: 12_000 },
      ],
      byStaff: [
        { userId: f.manager.userId, name: 'Manager', netVnd: 12_000 },
        { userId: f.owner.userId, name: 'Owner', netVnd: 3_000 },
      ],
    });
    const entries = await withTenant(f.tenantId, async (tx) => {
      const { rows } = await tx.execute<{
        kind: 'payment' | 'reversal';
        amountVnd: string;
        createdAt: string;
      }>(sql`SELECT p.kind, p.amount_vnd::text AS "amountVnd",
              to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
            FROM customer_payments p
           WHERE p.tenant_id = current_setting('app.tenant_id')::uuid
           ORDER BY p.created_at, p.id`);
      return rows.map((entry) => ({
        kind: entry.kind,
        amountVnd: vndFromText(entry.amountVnd),
        createdAt: entry.createdAt,
      }));
    });
    expect(report.totalVnd).toBe(periodRevenueVnd(entries, '2026-12-10', '2026-12-12'));
  });

  it('manager of branch A sees only branch A; branch B filter is empty', async () => {
    const f = await fixture();
    await f.payment({
      branchId: f.a,
      amountVnd: 100_000,
      createdAt: '2026-12-11T10:00:00.000000Z',
      actorUserId: f.owner.userId,
    });
    await f.payment({
      branchId: f.b,
      amountVnd: 40_000,
      createdAt: '2026-12-11T11:00:00.000000Z',
      actorUserId: f.manager.userId,
    });
    const day = 'from=2026-12-11&to=2026-12-11';
    expect(await f.parsed(f.manager.token, day)).toMatchObject({
      from: '2026-12-11',
      to: '2026-12-11',
      timeZone: REVENUE_REPORT_TIME_ZONE,
      totalVnd: 100_000,
      byBranch: [{ branchId: f.a, branchName: 'Branch A', netVnd: 100_000 }],
      byStaff: [{ userId: f.owner.userId, name: 'Owner', netVnd: 100_000 }],
    });
    expect(await f.parsed(f.manager.token, `${day}&branchIds=${f.b}`)).toMatchObject({
      from: '2026-12-11',
      to: '2026-12-11',
      timeZone: REVENUE_REPORT_TIME_ZONE,
      totalVnd: 0,
      byBranch: [],
      byStaff: [],
    });
  });

  it('sale with own scope gets 200 with zeros', async () => {
    const f = await fixture();
    await f.payment({
      branchId: f.a,
      amountVnd: 50_000,
      createdAt: '2026-12-11T10:00:00.000000Z',
      actorUserId: f.sale.userId,
    });
    expect(await f.parsed(f.sale.token, 'from=2026-12-11&to=2026-12-11')).toMatchObject({
      from: '2026-12-11',
      to: '2026-12-11',
      timeZone: REVENUE_REPORT_TIME_ZONE,
      totalVnd: 0,
      byBranch: [],
      byStaff: [],
    });
  });

  it('403 without report.view and right after the permission is revoked', async () => {
    const f = await fixture();
    expect(codeOf(await f.get(f.denied.token))).toBe('403 PERMISSION_DENIED');
    expect((await f.get(f.manager.token)).status).toBe(200);
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions WHERE permission_key='report.view'
        AND role_id IN (SELECT role_id FROM user_branch_roles WHERE user_id=${f.manager.userId})`),
    );
    expect(codeOf(await f.get(f.manager.token))).toBe('403 PERMISSION_DENIED');
  });

  it('keeps tenants apart: a foreign branch filter is empty and numbers do not change', async () => {
    const f = await fixture();
    await f.payment({
      branchId: f.a,
      amountVnd: 1_000,
      createdAt: '2026-12-11T10:00:00.000000Z',
      actorUserId: f.owner.userId,
    });
    const before = await f.parsed(f.owner.token, 'from=2026-12-11&to=2026-12-11');
    expect(before.totalVnd).toBe(1_000);
    const g = await fixture();
    await g.payment({
      branchId: g.b,
      amountVnd: 9_999,
      createdAt: '2026-12-11T10:00:00.000000Z',
      actorUserId: g.owner.userId,
    });
    expect(await f.parsed(f.owner.token, 'from=2026-12-11&to=2026-12-11')).toEqual(before);
    expect(
      await g.parsed(g.owner.token, `from=2026-12-11&to=2026-12-11&branchIds=${f.a}`),
    ).toMatchObject({
      from: '2026-12-11',
      to: '2026-12-11',
      timeZone: REVENUE_REPORT_TIME_ZONE,
      totalVnd: 0,
      byBranch: [],
      byStaff: [],
    });
  });

  it('returns zeros for an empty range', async () => {
    const f = await fixture();
    await f.payment({
      branchId: f.a,
      amountVnd: 1_000,
      createdAt: '2026-12-11T10:00:00.000000Z',
      actorUserId: f.owner.userId,
    });
    expect(await f.parsed(f.owner.token, 'from=2025-03-01&to=2025-03-02')).toMatchObject({
      from: '2025-03-01',
      to: '2025-03-02',
      timeZone: REVENUE_REPORT_TIME_ZONE,
      totalVnd: 0,
      byBranch: [],
      byStaff: [],
    });
  });

  it('assigns 23:59 and 00:00 Vietnam time to the right days', async () => {
    const f = await fixture();
    const at = (createdAt: string, amountVnd: number) =>
      f.payment({
        branchId: f.a,
        amountVnd,
        createdAt,
        actorUserId: f.owner.userId,
      });
    await at('2026-12-10T16:59:59.999999Z', 1_000);
    await at('2026-12-10T17:00:00.000000Z', 2_000);
    await at('2026-12-11T16:59:59.999999Z', 4_000);
    await at('2026-12-11T17:00:00.000000Z', 8_000);
    const day = async (d: string) => (await f.parsed(f.owner.token, `from=${d}&to=${d}`)).totalVnd;
    expect(await day('2026-12-10')).toBe(1_000);
    expect(await day('2026-12-11')).toBe(6_000);
    expect(await day('2026-12-12')).toBe(8_000);
  });

  it('credits a later-period reversal negatively to the original collector and branch', async () => {
    const f = await fixture();
    const original = await f.payment({
      branchId: f.a,
      amountVnd: 120_000,
      createdAt: '2026-12-11T10:00:00.000000Z',
      actorUserId: f.owner.userId,
    });
    await f.payment({
      branchId: f.a,
      amountVnd: 120_000,
      createdAt: '2026-12-12T10:00:00.000000Z',
      actorUserId: f.manager.userId,
      kind: 'reversal',
      reversesPaymentId: original,
      reason: 'Wrong amount',
    });
    expect(await f.parsed(f.owner.token, 'from=2026-12-12&to=2026-12-12')).toMatchObject({
      from: '2026-12-12',
      to: '2026-12-12',
      timeZone: REVENUE_REPORT_TIME_ZONE,
      totalVnd: -120_000,
      byBranch: [{ branchId: f.a, branchName: 'Branch A', netVnd: -120_000 }],
      byStaff: [{ userId: f.owner.userId, name: 'Owner', netVnd: -120_000 }],
    });
    expect(await f.parsed(f.owner.token, 'from=2026-12-11&to=2026-12-11')).toMatchObject({
      totalVnd: 120_000,
      byStaff: [{ userId: f.owner.userId, name: 'Owner', netVnd: 120_000 }],
    });
  });

  it('accepts 92 days and refuses 93', async () => {
    const f = await fixture();
    expect(await f.parsed(f.owner.token, 'from=2026-01-01&to=2026-04-02')).toMatchObject({
      from: '2026-01-01',
      to: '2026-04-02',
      totalVnd: 0,
      byBranch: [],
      byStaff: [],
    });
    expect(codeOf(await f.get(f.owner.token, 'from=2026-01-01&to=2026-04-03'))).toBe(
      '400 BAD_REQUEST',
    );
  });

  it('refuses malformed queries and branch filters', async () => {
    const f = await fixture();
    for (const query of [
      'from=2026-01-03&to=2026-01-02',
      'from=2026-02-30',
      'foo=1',
      'from=2000-01-01',
      'from=2026-01-01&to=2026-01-02&branchIds=',
    ]) {
      expect(codeOf(await f.get(f.owner.token, query)), query).toBe(
        query.includes('branchIds') ? '400 INVALID_BRANCH_FILTER' : '400 BAD_REQUEST',
      );
    }
    expect(codeOf(await f.get(f.owner.token, 'branchIds=nope'))).toBe('400 INVALID_BRANCH_FILTER');
  });

  it('defaults to today in Vietnam and the last 7 days; only to shifts from', async () => {
    const f = await fixture();
    const { rows } = await withTenant(f.tenantId, (tx) =>
      tx.execute<{ today: string }>(
        sql`SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text AS "today"`,
      ),
    );
    const today = rows[0]!.today;
    const current = await f.parsed(f.owner.token);
    expect(current.to).toBe(today);
    expect(current.from).toBe(minusDays(today, 6));
    expect(await f.parsed(f.owner.token, 'to=2026-12-12')).toMatchObject({
      to: '2026-12-12',
      from: '2026-12-06',
    });
  });
});
