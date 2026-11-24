// S4-03b, migration 0056: booking_links and appointment_holds under real spa_app grants and FORCE
// RLS, through withTenant with two tenants; plus the decision 34 lock point (branch_performers rows
// locked FOR NO KEY UPDATE) proved on two real spa_app connections. Digests are local sha256 values
// of random bytes, never a real token. S6-04b, migration 0070: booking_links.campaign_id (INSERT
// only, composite FK to a campaign of the same tenant and branch).
import { createHash, randomBytes } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branchPerformers,
  branchServices,
  branches,
  conversations,
  customers,
  services,
  users,
} from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { onFreshConnection, sqlState, type Query } from '../support/db.js';

const T0 = '2030-01-07T03:00:00Z';
const newDigest = () => createHash('sha256').update(randomBytes(32)).digest();

const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));

const insertLink = (f: Fixture, id: string, digest: Buffer) => sql`INSERT INTO booking_links
  (id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
  VALUES (${id},${f.tenantId},${f.customerId},${f.branchId},${f.conversationId},'booking',
    ${digest},now() + interval '7 days',${f.userId})`;

const insertHold = (f: Fixture, id: string) => sql`INSERT INTO appointment_holds
  (id,tenant_id,kind,booking_link_id,branch_id,performer_user_id,starts_at,ends_at,blocked_until,expires_at)
  VALUES (${id},${f.tenantId},'booking',${f.linkId},${f.branchId},${f.userId},
    ${T0}::timestamptz,${T0}::timestamptz + interval '1 hour',${T0}::timestamptz + interval '1 hour',
    now() + interval '15 minutes')`;

type Fixture = {
  tenantId: string;
  branchId: string;
  userId: string;
  customerId: string;
  conversationId: string;
  linkId: string;
};

// Two branches; one performer working at both; a 1-1 conversation at the first branch; one
// booking link and one live booking hold of that link.
async function fixture() {
  const tenantId = await createTestTenant('Booking links');
  const branchId = uuidv7();
  const otherBranchId = uuidv7();
  const userId = uuidv7();
  const accountId = uuidv7();
  const customerId = uuidv7();
  const conversationId = uuidv7();
  const serviceId = uuidv7();
  const linkId = uuidv7();
  const holdId = uuidv7();
  const digest = newDigest();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values([
      { id: branchId, tenantId, name: 'Branch' },
      { id: otherBranchId, tenantId, name: 'Branch 2' },
    ]);
    await tx
      .insert(users)
      .values({ id: userId, tenantId, fullName: 'Staff', email: 'staff@spa.vn' });
    expect(
      await createChannelAccount(
        tx,
        { id: accountId, tenantId, branchId, kind: 'zalo_personal', createdBy: userId },
        1,
      ),
    ).toEqual({ ok: true, id: accountId });
    await tx
      .insert(customers)
      .values({ id: customerId, tenantId, primaryBranchId: branchId, source: 'zalo' });
    await tx.insert(conversations).values({
      id: conversationId,
      tenantId,
      channelAccountId: accountId,
      branchId,
      threadType: 'user',
      threadId: 'thread',
      customerId,
      statusAt: new Date(),
      lastMessageAt: new Date(),
    });
    await tx
      .insert(services)
      .values({ id: serviceId, tenantId, name: 'Massage', durationMinutes: 60 });
    await tx.insert(branchServices).values({ tenantId, branchId, serviceId });
    await tx.insert(branchPerformers).values([
      { tenantId, branchId, userId },
      { tenantId, branchId: otherBranchId, userId },
    ]);
  });
  const f = {
    tenantId,
    branchId,
    otherBranchId,
    userId,
    accountId,
    customerId,
    conversationId,
    linkId,
    digest,
  };
  await withTenant(tenantId, async (tx) => {
    await tx.execute(insertLink(f, linkId, digest));
    await tx.execute(insertHold(f, holdId));
  });
  return { ...f, holdId };
}

const rows = async (tenantId: string, statement: SQL) => (await asApp(tenantId, statement)).rows;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One transaction on a fresh spa_app connection under the tenant; `onBegin` sees its pid. */
const inTransaction = (
  tenantId: string,
  steps: (q: Query) => Promise<void>,
  onBegin: (pid: number) => void = () => undefined,
) =>
  onFreshConnection(async (q) => {
    await q('BEGIN');
    try {
      const [row] = await q('SELECT pg_backend_pid() AS pid');
      onBegin((row as { pid: number }).pid);
      await q(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
      // A missed lock must fail the test, never hang it.
      await q(`SET LOCAL lock_timeout = '5s'`);
      await steps(q);
      await q('COMMIT');
    } catch (error) {
      await q('ROLLBACK');
      throw error;
    }
  });

afterAll(closeDatabase);

describe('booking_links and appointment_holds as spa_app', () => {
  it('a digest lookup only finds the caller tenant row; B reads and updates nothing of A', async () => {
    const a = await fixture();
    const b = await fixture();
    const lookup = (tenantId: string, digest: Buffer) =>
      rows(
        tenantId,
        sql`SELECT id FROM booking_links WHERE tenant_id = ${tenantId} AND token_digest = ${digest}`,
      );
    expect(await lookup(a.tenantId, a.digest)).toEqual([{ id: a.linkId }]);
    expect(await lookup(b.tenantId, a.digest)).toEqual([]);
    for (const table of ['booking_links', 'appointment_holds']) {
      const seen = await rows(
        b.tenantId,
        sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE tenant_id = ${a.tenantId}`,
      );
      expect(seen, table).toEqual([{ n: 0 }]);
    }
    const revoke = sql`UPDATE booking_links SET revoked_at = now() WHERE id = ${a.linkId}`;
    expect((await asApp(b.tenantId, revoke)).rowCount).toBe(0);
    const release = sql`UPDATE appointment_holds SET released_at = now() WHERE id = ${a.holdId}`;
    expect((await asApp(b.tenantId, release)).rowCount).toBe(0);
    const kept = await rows(
      a.tenantId,
      sql`SELECT l.revoked_at, h.released_at FROM booking_links l
        JOIN appointment_holds h ON h.booking_link_id = l.id WHERE l.id = ${a.linkId}`,
    );
    expect(kept).toEqual([{ revoked_at: null, released_at: null }]);
  });

  it('rejects an INSERT for another tenant in both tables (42501)', async () => {
    const a = await fixture();
    const b = await fixture();
    for (const statement of [insertLink(a, uuidv7(), newDigest()), insertHold(a, uuidv7())]) {
      expect(await sqlState(asApp(b.tenantId, statement))).toBe('42501');
    }
  });

  it.each([
    ['DELETE', sql`DELETE FROM booking_links`],
    ['UPDATE token_digest', sql`UPDATE booking_links SET token_digest = token_digest`],
    ['UPDATE expires_at', sql`UPDATE booking_links SET expires_at = expires_at`],
    ['UPDATE customer_id', sql`UPDATE booking_links SET customer_id = customer_id`],
    ['UPDATE purpose', sql`UPDATE booking_links SET purpose = purpose`],
    ['UPDATE tenant_id', sql`UPDATE booking_links SET tenant_id = tenant_id`],
    ['UPDATE campaign_id', sql`UPDATE booking_links SET campaign_id = campaign_id`],
  ] as const)('booking_links: cannot %s (42501)', async (_what, statement) => {
    const a = await fixture();
    expect(await sqlState(asApp(a.tenantId, statement))).toBe('42501');
  });

  it.each(['revoked_at', 'created_at'] as const)(
    'booking_links: cannot INSERT %s (42501)',
    async (column) => {
      const a = await fixture();
      const statement = sql`INSERT INTO booking_links
        (id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by,${sql.identifier(column)})
        VALUES (${uuidv7()},${a.tenantId},${a.customerId},${a.branchId},${a.conversationId},'booking',
          ${newDigest()},now() + interval '1 day',${a.userId},now())`;
      expect(await sqlState(asApp(a.tenantId, statement))).toBe('42501');
    },
  );

  it('booking_links: spa_app inserts a campaign link; a campaign of another tenant is refused (23503)', async () => {
    const a = await fixture();
    const b = await fixture();
    // One segment and one campaign at the fixture branch of each tenant (as the 0069 seed).
    const seedCampaign = async (f: typeof a) => {
      const segmentId = uuidv7();
      const campaignId = uuidv7();
      await withTenant(f.tenantId, async (tx) => {
        await tx.execute(sql`INSERT INTO segments
          (id, tenant_id, branch_id, name, filter, filter_version, created_by)
          VALUES (${segmentId}, ${f.tenantId}, ${f.branchId}, 'VIP', '{}', 1, ${f.userId})`);
        await tx.execute(sql`INSERT INTO campaigns
          (id, tenant_id, branch_id, channel_account_id, name, segment_id, template, created_by)
          VALUES (${campaignId}, ${f.tenantId}, ${f.branchId}, ${f.accountId}, 'Campaign',
            ${segmentId}, 'Hello', ${f.userId})`);
      });
      return campaignId;
    };
    const campaignA = await seedCampaign(a);
    const campaignB = await seedCampaign(b);
    const insertCampaignLink = (campaignId: string) => sql`INSERT INTO booking_links
      (id,tenant_id,customer_id,branch_id,conversation_id,purpose,campaign_id,token_digest,expires_at,created_by)
      VALUES (${uuidv7()},${a.tenantId},${a.customerId},${a.branchId},${a.conversationId},'booking',
        ${campaignId},${newDigest()},now() + interval '7 days',${a.userId})
      RETURNING campaign_id`;
    expect(await rows(a.tenantId, insertCampaignLink(campaignA))).toEqual([
      { campaign_id: campaignA },
    ]);
    expect(await sqlState(asApp(a.tenantId, insertCampaignLink(campaignB)))).toBe('23503');
  });

  it('booking_links: revokes once, the first revocation stays', async () => {
    const a = await fixture();
    const revoke = (at: string) =>
      asApp(
        a.tenantId,
        sql`UPDATE booking_links SET revoked_at = ${at}::timestamptz, updated_at = now()
          WHERE id = ${a.linkId}`,
      );
    expect((await revoke('2030-01-01T00:00:00Z')).rowCount).toBe(1);
    await revoke('2031-01-01T00:00:00Z');
    const kept = await rows(
      a.tenantId,
      sql`SELECT revoked_at = '2030-01-01T00:00:00Z'::timestamptz AS first
        FROM booking_links WHERE id = ${a.linkId}`,
    );
    expect(kept).toEqual([{ first: true }]);
  });

  it.each([
    ['starts_at', sql`UPDATE appointment_holds SET starts_at = starts_at`],
    ['expires_at', sql`UPDATE appointment_holds SET expires_at = expires_at`],
    ['performer_user_id', sql`UPDATE appointment_holds SET performer_user_id = performer_user_id`],
    ['booking_link_id', sql`UPDATE appointment_holds SET booking_link_id = booking_link_id`],
  ] as const)('appointment_holds: cannot UPDATE %s (42501)', async (_column, statement) => {
    const a = await fixture();
    expect(await sqlState(asApp(a.tenantId, statement))).toBe('42501');
  });

  it('appointment_holds: cannot INSERT released_at (42501)', async () => {
    const a = await fixture();
    await asApp(
      a.tenantId,
      sql`UPDATE appointment_holds SET released_at = now() WHERE id = ${a.holdId}`,
    );
    const statement = sql`INSERT INTO appointment_holds
      (id,tenant_id,kind,booking_link_id,branch_id,performer_user_id,starts_at,ends_at,blocked_until,expires_at,released_at)
      VALUES (${uuidv7()},${a.tenantId},'booking',${a.linkId},${a.branchId},${a.userId},
        ${T0}::timestamptz,${T0}::timestamptz + interval '1 hour',${T0}::timestamptz + interval '1 hour',
        now() + interval '15 minutes',now())`;
    expect(await sqlState(asApp(a.tenantId, statement))).toBe('42501');
  });

  it('appointment_holds: a live hold cannot be deleted, a released one can', async () => {
    const a = await fixture();
    const remove = sql`DELETE FROM appointment_holds WHERE id = ${a.holdId}`;
    expect(await sqlState(asApp(a.tenantId, remove))).toBe('42501');
    const release = sql`UPDATE appointment_holds SET released_at = now(), updated_at = now()
      WHERE id = ${a.holdId}`;
    expect((await asApp(a.tenantId, release)).rowCount).toBe(1);
    expect((await asApp(a.tenantId, remove)).rowCount).toBe(1);
  });

  it.each(['booking_links', 'appointment_holds'])('cannot TRUNCATE %s (42501)', async (table) => {
    const a = await fixture();
    const truncate = sql`TRUNCATE ${sql.identifier(table)}`;
    expect(await sqlState(asApp(a.tenantId, truncate))).toBe('42501');
  });

  it('a performer row lock (FOR NO KEY UPDATE, both branches) serialises two writers', async () => {
    const a = await fixture();
    const lock = `SELECT 1 FROM branch_performers WHERE tenant_id = $1 AND user_id = $2
      ORDER BY user_id, branch_id FOR NO KEY UPDATE`;
    const params = [a.tenantId, a.userId];
    let secondPid: number | undefined;
    let secondSettled = false;
    let second: Promise<void> | undefined;
    await inTransaction(a.tenantId, async (qa) => {
      expect(await qa(lock, params)).toHaveLength(2);
      second = inTransaction(
        a.tenantId,
        async (qb) => {
          expect(await qb(lock, params)).toHaveLength(2);
        },
        (pid) => (secondPid = pid),
      ).finally(() => (secondSettled = true));
      second.catch(() => undefined);
      let blocked = false;
      for (let i = 0; i < 100 && !blocked && !secondSettled; i += 1) {
        await sleep(30);
        if (secondPid === undefined) continue;
        const [row] = await qa(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`, [
          secondPid,
        ]);
        blocked =
          (row as { wait_event_type: string | null } | undefined)?.wait_event_type === 'Lock';
      }
      await sleep(300);
      expect(secondSettled, 'B finished before A committed').toBe(false);
      expect(blocked, 'B never waited on a lock').toBe(true);
    });
    await second;
    expect(secondSettled).toBe(true);
  });
});
