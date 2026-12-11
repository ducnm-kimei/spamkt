// S15-02a / migration 0092 (ADR 0003 M1): channel_account_branches as spa_app under withTenant,
// and refused to spa_platform, spa_gateway and spa_relay. Owner-side catalog, backfill and the
// one-session checks: db/channel-account-branches.test.sql.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branches, channelAccountBranches, users } from '../../src/db/schema/index.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import {
  onFreshConnection,
  onGatewayConnection,
  onRelayConnection,
  sqlState,
} from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));

async function linkTenant() {
  const tenantId = await createTestTenant('Channel links');
  const [branchId, branch2Id, userId, accountId] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values([
      { id: branchId, tenantId, name: 'Branch 1' },
      { id: branch2Id, tenantId, name: 'Branch 2' },
    ]);
    await tx
      .insert(users)
      .values({ id: userId, tenantId, fullName: 'Owner', email: 'owner@spa.vn' });
    await tx.execute(sql`INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, created_by)
    VALUES (${accountId}, ${tenantId}, ${branchId}, 'zalo_personal', ${userId})`);
  });
  return { tenantId, branchId, branch2Id, userId, accountId };
}
type Linked = Awaited<ReturnType<typeof linkTenant>>;
const links = (t: Linked) =>
  withTenant(t.tenantId, (tx) =>
    tx
      .select({
        channelAccountId: channelAccountBranches.channelAccountId,
        branchId: channelAccountBranches.branchId,
        isDefault: channelAccountBranches.isDefault,
        createdBy: channelAccountBranches.createdBy,
      })
      .from(channelAccountBranches)
      .orderBy(channelAccountBranches.isDefault, channelAccountBranches.branchId),
  );

afterAll(closeDatabase);

describe('channel_account_branches as spa_app', () => {
  it('an account INSERT links its branch as the default, with created_by', async () => {
    const t = await linkTenant();
    expect(await links(t)).toEqual([
      { channelAccountId: t.accountId, branchId: t.branchId, isDefault: true, createdBy: t.userId },
    ]);
  });

  it('INSERT a second branch, UPDATE is_default/updated_at and DELETE succeed', async () => {
    const t = await linkTenant();
    await asApp(
      t.tenantId,
      sql`INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id, created_by)
      VALUES (${t.tenantId}, ${t.accountId}, ${t.branch2Id}, ${t.userId})`,
    );
    const updated = await asApp(
      t.tenantId,
      sql`UPDATE channel_account_branches SET is_default = true, updated_at = now()
      WHERE channel_account_id = ${t.accountId} AND branch_id = ${t.branch2Id}`,
    );
    expect(updated.rowCount).toBe(1);
    expect((await links(t)).filter((l) => l.isDefault)).toHaveLength(2);
    const deleted = await asApp(
      t.tenantId,
      sql`DELETE FROM channel_account_branches WHERE branch_id = ${t.branch2Id}`,
    );
    expect(deleted.rowCount).toBe(1);
    expect(await links(t)).toHaveLength(1);
  });

  it.each([
    ['branch_id', sql`branch_id = branch_id`],
    ['channel_account_id', sql`channel_account_id = channel_account_id`],
    ['created_by', sql`created_by = NULL`],
    ['created_at', sql`created_at = now()`],
  ])('UPDATE of %s is denied (42501)', async (_column, set) => {
    const t = await linkTenant();
    expect(await sqlState(asApp(t.tenantId, sql`UPDATE channel_account_branches SET ${set}`))).toBe(
      '42501',
    );
  });

  it('a raw removal of the account keeps its link and clears the default', async () => {
    const t = await linkTenant();
    const removed = await asApp(
      t.tenantId,
      sql`UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped',
      removed_at = now() WHERE id = ${t.accountId}`,
    );
    expect(removed.rowCount).toBe(1);
    expect(await links(t)).toEqual([
      {
        channelAccountId: t.accountId,
        branchId: t.branchId,
        isDefault: false,
        createdBy: t.userId,
      },
    ]);
  });

  it("tenant B cannot see A's links, write A's tenant id, or link A's account", async () => {
    const a = await linkTenant();
    const b = await linkTenant();
    expect(
      (
        await asApp(
          b.tenantId,
          sql`SELECT branch_id FROM channel_account_branches WHERE channel_account_id = ${a.accountId}`,
        )
      ).rows,
    ).toEqual([]);
    expect(
      await sqlState(
        asApp(
          b.tenantId,
          sql`INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id)
          VALUES (${a.tenantId}, ${a.accountId}, ${a.branch2Id})`,
        ),
      ),
    ).toBe('42501');
    expect(
      await sqlState(
        asApp(
          b.tenantId,
          sql`INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id)
          VALUES (${b.tenantId}, ${a.accountId}, ${b.branch2Id})`,
        ),
      ),
    ).toBe('23503');
  });

  it('a fresh connection without tenant context fails (42704)', async () => {
    expect(
      await sqlState(onFreshConnection((q) => q('SELECT 1 FROM channel_account_branches'))),
    ).toBe('42704');
  });

  it('TRUNCATE is denied (42501)', async () => {
    const t = await linkTenant();
    expect(await sqlState(asApp(t.tenantId, sql`TRUNCATE channel_account_branches`))).toBe('42501');
  });
});

describe('channel_account_branches for other roles', () => {
  const select = 'SELECT 1 FROM channel_account_branches';
  const insert = (t: Linked) =>
    `INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id)
    VALUES ('${t.tenantId}', '${t.accountId}', '${t.branch2Id}')`;

  it('spa_platform cannot SELECT or INSERT', async () => {
    const t = await linkTenant();
    for (const statement of [select, insert(t)]) {
      expect(
        await sqlState(withPlatformTenant(t.tenantId, (tx) => tx.execute(sql.raw(statement)))),
      ).toBe('42501');
    }
  });

  it('spa_gateway and spa_relay cannot SELECT or INSERT', async () => {
    const t = await linkTenant();
    for (const statement of [select, insert(t)]) {
      // Without tenant context, planning the RLS policy can fail with 42704 before the privilege
      // check; either way the role is refused (same pattern as clinical-profiles-photos).
      expect(['42501', '42704']).toContain(
        await sqlState(onGatewayConnection((q) => q(statement))),
      );
      expect(['42501', '42704']).toContain(await sqlState(onRelayConnection((q) => q(statement))));
    }
  });
});
