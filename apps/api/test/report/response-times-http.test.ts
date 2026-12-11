// S3-16e; US-INB-15; brainstorm §3.8; invariants 1, 2, 7: real HTTP, scopes and RLS.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { responseTimeReportSchema } from '@spamkt/shared';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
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
async function fixture() {
  const tenantId = await createTestTenant(`Report ${uuidv7()}`);
  const host = `report-${uuidv7()}.spa.localhost`;
  bindHost(host, tenantId);
  const [owner, manager, sale, denied] = await Promise.all(
    ['Owner', 'Manager', 'Sale', 'Custom'].map((name) => signedIn(tenantId, name)),
  );
  const [a, b] = [uuidv7(), uuidv7()];
  const accounts: string[] = [];
  await withTenant(tenantId, async (tx) => {
    await seedSystemRoles(tx, tenantId);
    await tx.insert(branches).values([
      { id: a, tenantId, name: 'A' },
      { id: b, tenantId, name: 'B' },
    ]);
    await tx.execute(
      sql`INSERT INTO roles (id, tenant_id, name) VALUES (${uuidv7()}, ${tenantId}, 'No reports')`,
    );
    const { rows } = await tx.execute<{ id: string; system_key: string | null }>(
      sql`SELECT id, system_key FROM roles`,
    );
    for (const [person, key, branchId] of [
      [owner!, 'owner', null],
      [manager!, 'manager', a],
      [sale!, 'sale', b],
    ] as const) {
      await tx.insert(userBranchRoles).values({
        tenantId,
        userId: person.userId,
        branchId,
        roleId: rows.find((r) => r.system_key === key)!.id,
      });
    }
    await tx.insert(userBranchRoles).values({
      tenantId,
      userId: denied!.userId,
      branchId: null,
      roleId: rows.find((r) => r.system_key === null)!.id,
    });
    for (const [branchId, secondsList] of [
      [a, [60, 120, 600]],
      [b, [1200, 2400]],
    ] as const) {
      const account = await createChannelAccount(
        tx,
        { tenantId, branchId, kind: 'zalo_personal', createdBy: owner!.userId },
        1,
      );
      if (!account.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
      accounts.push(account.id);
      const customerId = uuidv7();
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, full_name, source)
        VALUES (${customerId}, ${tenantId}, ${branchId}, 'Private Customer Marker', 'zalo')`);
      for (const seconds of [...secondsList, 0]) {
        const id = uuidv7();
        await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status_at, last_message_at, awaiting_reply_since)
          VALUES (${id}, ${tenantId}, ${branchId}, ${account.id}, ${customerId}, 'user', ${id}, now(), now(),
          CASE WHEN ${seconds} = 0 THEN '2026-01-02T01:00:00Z'::timestamptz ELSE NULL END)`);
        if (seconds > 0)
          await tx.execute(sql`INSERT INTO conversation_response_events
          (id, tenant_id, conversation_id, branch_id, inbound_at, responded_at, responder_user_id, origin, response_seconds)
          VALUES (${uuidv7()}, ${tenantId}, ${id}, ${branchId}, '2026-01-02T00:00:00Z',
            '2026-01-02T00:00:00Z'::timestamptz + make_interval(secs => ${seconds}),
            ${seconds === 2400 ? null : sale!.userId}, ${seconds === 2400 ? 'other_device' : 'staff'}, ${seconds})`);
      }
    }
  });
  const get = (token = owner!.token, query = 'from=2026-01-02&to=2026-01-02') =>
    call(server, 'GET', host, `/reports/response-times?${query}`, token);
  const [accountA, accountB] = accounts as [string, string];
  return {
    tenantId,
    host,
    a,
    b,
    accountA,
    accountB,
    owner: owner!,
    manager: manager!,
    sale: sale!,
    denied: denied!,
    get,
  };
}
const empty = {
  conversations: 0,
  answered: 0,
  answeredWithinSla: 0,
  overdueOpen: 0,
  withinSlaRate: null,
  medianSeconds: null,
  p90Seconds: null,
};

describe('response time report HTTP', () => {
  it('aggregates all, branch and own scopes, excludes foreign tenants and private data', async () => {
    const f = await fixture();
    await fixture(); // A second tenant with identical dates must never double the numbers.
    const reply = await f.get();
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.text).not.toContain('Private Customer Marker');
    const report = responseTimeReportSchema.parse(JSON.parse(reply.text));
    expect(report.totals).toEqual({
      conversations: 7,
      answered: 5,
      answeredWithinSla: 3,
      overdueOpen: 2,
      withinSlaRate: 3 / 7,
      medianSeconds: 600,
      p90Seconds: 1920,
    });
    // One Zalo account per fixture branch, all unnamed: by display_name (NULLS LAST), then id.
    expect(report.byChannelAccount.map((r) => r.channelAccountId)).toEqual(
      [f.accountA, f.accountB].sort(),
    );
    expect(report.byChannelAccount.map((r) => r.channelAccountName)).toEqual([null, null]);
    expect(report.byResponder.map((r) => [r.origin, r.answered, r.overdueOpen])).toEqual([
      ['staff', 4, 0],
      ['other_device', 1, 0],
    ]);
    const branch = responseTimeReportSchema.parse(JSON.parse((await f.get(f.manager.token)).text));
    expect(branch.byChannelAccount.map((r) => r.channelAccountId)).toEqual([f.accountA]);
    expect(branch.totals).toEqual({
      conversations: 4,
      answered: 3,
      answeredWithinSla: 3,
      overdueOpen: 1,
      withinSlaRate: 0.75,
      medianSeconds: 120,
      p90Seconds: 504,
    });
    const outside = responseTimeReportSchema.parse(
      JSON.parse(
        (await f.get(f.manager.token, `from=2026-01-02&to=2026-01-02&branchIds=${f.b}`)).text,
      ),
    );
    expect(outside).toMatchObject({ totals: empty, byChannelAccount: [], byResponder: [] });
    const own = responseTimeReportSchema.parse(JSON.parse((await f.get(f.sale.token)).text));
    expect(own.totals).toMatchObject({ answered: 4, overdueOpen: 0 });
    expect(own.byResponder).toHaveLength(1);
    expect(own.byResponder[0]?.userId).toBe(f.sale.userId);
    expect(codeOf(await f.get(f.denied.token))).toBe('403 PERMISSION_DENIED');
  });
  it('validates ranges and query keys, handles SLA off and default Vietnam dates', async () => {
    const f = await fixture();
    for (const query of [
      'from=2026-01-03&to=2026-01-02',
      'from=2026-01-01&to=2026-04-03',
      'foo=1',
    ]) {
      expect(codeOf(await f.get(f.owner.token, query))).toBe('400 BAD_REQUEST');
    }
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`UPDATE tenants SET settings = '{"inbox":{"slaMinutes":null}}'::jsonb`),
    );
    const report = responseTimeReportSchema.parse(JSON.parse((await f.get()).text));
    expect(report.slaMinutes).toBeNull();
    expect(report.totals).toMatchObject({
      answeredWithinSla: 0,
      overdueOpen: 0,
      withinSlaRate: null,
    });
    const defaults = responseTimeReportSchema.parse(
      JSON.parse((await f.get(f.owner.token, '')).text),
    );
    const { rows } = await withTenant(f.tenantId, (tx) =>
      tx.execute<{ today: string; first: string }>(sql`
      SELECT to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today,
      to_char((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 6, 'YYYY-MM-DD') AS first`),
    );
    expect([defaults.from, defaults.to]).toEqual([rows[0]!.first, rows[0]!.today]);
  });
  it('assigns the 17:00 UTC boundary to the next Vietnam day', async () => {
    const f = await fixture();
    await withTenant(f.tenantId, async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM conversations ORDER BY id LIMIT 1`,
      );
      for (const inbound of ['2026-01-01T16:59:59Z', '2026-01-01T17:00:00Z']) {
        await tx.execute(sql`INSERT INTO conversation_response_events
          (id, tenant_id, conversation_id, branch_id, inbound_at, responded_at, origin, response_seconds)
          SELECT ${uuidv7()}, tenant_id, id, branch_id, ${inbound}::timestamptz,
            ${inbound}::timestamptz + interval '60 seconds', 'other_device', 60
          FROM conversations WHERE id = ${rows[0]!.id}`);
      }
    });
    const previous = responseTimeReportSchema.parse(
      JSON.parse((await f.get(f.owner.token, 'from=2026-01-01&to=2026-01-01')).text),
    );
    const current = responseTimeReportSchema.parse(JSON.parse((await f.get()).text));
    expect(previous.totals.answered).toBe(1);
    expect(current.totals.answered).toBe(6);
  });
  // S15-04b (ADR 0003 M8; permissions.md §7.13): rows are Zalo accounts, a branch scope or filter
  // means the accounts listed for those branches, and a conversation counts once in the totals.
  it('groups by Zalo account and scopes by the account branch list', async () => {
    const f = await fixture();
    const c = uuidv7();
    const [managerB, managerC] = await Promise.all(
      ['Manager B', 'Manager C'].map((name) => signedIn(f.tenantId, name)),
    );
    await withTenant(f.tenantId, async (tx) => {
      await tx.insert(branches).values({ id: c, tenantId: f.tenantId, name: 'C' });
      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM roles WHERE system_key = 'manager'`,
      );
      for (const [person, branchId] of [
        [managerB!, f.b],
        [managerC!, c],
      ] as const) {
        await tx.insert(userBranchRoles).values({
          tenantId: f.tenantId,
          userId: person.userId,
          branchId,
          roleId: rows[0]!.id,
        });
      }
    });
    const report = async (token: string, query = 'from=2026-01-02&to=2026-01-02') =>
      responseTimeReportSchema.parse(JSON.parse((await f.get(token, query)).text));

    const before = await report(managerB!.token);
    expect(before.byChannelAccount.map((r) => r.channelAccountId)).toEqual([f.accountB]);
    expect(before.totals.conversations).toBe(3);

    // The account of A is linked to B too: the B manager now sees its numbers.
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id)
        VALUES (${f.tenantId}, ${f.accountA}, ${f.b})`),
    );
    const linked = await report(managerB!.token);
    expect(linked.byChannelAccount.map((r) => r.channelAccountId)).toEqual(
      [f.accountA, f.accountB].sort(),
    );
    expect(linked.totals.conversations).toBe(7);
    const rowA = linked.byChannelAccount.find((r) => r.channelAccountId === f.accountA);
    expect(rowA).toMatchObject({ conversations: 4, answered: 3, overdueOpen: 1 });

    // Both branches filtered: the account listed at A and B still counts each conversation once.
    const both = await report(
      f.owner.token,
      `from=2026-01-02&to=2026-01-02&branchIds=${f.a},${f.b}`,
    );
    expect(both.totals.conversations).toBe(7);
    expect(both.totals.answered).toBe(5);
    expect(both.byChannelAccount).toHaveLength(2);

    // A manager of a branch no account lists sees no account and counts nothing.
    const outside = await report(managerC!.token);
    expect(outside).toMatchObject({ totals: empty, byChannelAccount: [] });
  });
});
