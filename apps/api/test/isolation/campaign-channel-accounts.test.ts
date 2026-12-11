// S15-08a / migration 0097 (ADR 0003 M3/M11): campaign_channel_accounts as spa_app under
// withTenant, and refused to spa_platform, spa_gateway and spa_relay. Owner-side catalog, backfill
// and FK checks: db/campaign-channel-accounts.test.sql.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { campaignChannelAccounts } from '../../src/db/schema/index.js';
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

async function campaignTenant() {
  const tenantId = await createTestTenant('Campaign set');
  const [branchId, userId, accountId, account2Id, segmentId, campaignId] = [
    uuidv7(),
    uuidv7(),
    uuidv7(),
    uuidv7(),
    uuidv7(),
    uuidv7(),
  ];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(
      sql`INSERT INTO branches (id, tenant_id, name) VALUES (${branchId}, ${tenantId}, 'Branch 1')`,
    );
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email)
      VALUES (${userId}, ${tenantId}, 'Marketer', 'marketer@spa.vn')`);
    await tx.execute(sql`INSERT INTO channel_accounts (id, tenant_id, branch_id, kind)
      VALUES (${accountId}, ${tenantId}, ${branchId}, 'zalo_personal'),
             (${account2Id}, ${tenantId}, ${branchId}, 'zalo_personal')`);
    await tx.execute(sql`INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by)
      VALUES (${segmentId}, ${tenantId}, ${branchId}, 'VIP', '{}', 1, ${userId})`);
    await tx.execute(sql`INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, name, segment_id, template, created_by)
      VALUES (${campaignId}, ${tenantId}, ${branchId}, ${accountId}, 'Campaign', ${segmentId}, 'Hello', ${userId})`);
  });
  return { tenantId, branchId, userId, accountId, account2Id, segmentId, campaignId };
}
type Fixture = Awaited<ReturnType<typeof campaignTenant>>;
const setOf = (t: Fixture) =>
  withTenant(t.tenantId, (tx) =>
    tx
      .select({
        campaignId: campaignChannelAccounts.campaignId,
        channelAccountId: campaignChannelAccounts.channelAccountId,
      })
      .from(campaignChannelAccounts)
      .orderBy(campaignChannelAccounts.channelAccountId),
  );

afterAll(closeDatabase);

describe('campaign_channel_accounts as spa_app', () => {
  it('a campaign INSERT puts its primary account in the set', async () => {
    const t = await campaignTenant();
    expect(await setOf(t)).toEqual([{ campaignId: t.campaignId, channelAccountId: t.accountId }]);
  });

  it('INSERT of a secondary account succeeds; UPDATE and DELETE are denied (42501)', async () => {
    const t = await campaignTenant();
    await asApp(
      t.tenantId,
      sql`INSERT INTO campaign_channel_accounts (tenant_id, campaign_id, channel_account_id)
      VALUES (${t.tenantId}, ${t.campaignId}, ${t.account2Id})`,
    );
    expect((await setOf(t)).map((r) => r.channelAccountId).sort()).toEqual(
      [t.accountId, t.account2Id].sort(),
    );
    expect(
      await sqlState(
        asApp(t.tenantId, sql`UPDATE campaign_channel_accounts SET updated_at = now()`),
      ),
    ).toBe('42501');
    expect(
      await sqlState(
        asApp(
          t.tenantId,
          sql`DELETE FROM campaign_channel_accounts WHERE channel_account_id = ${t.account2Id}`,
        ),
      ),
    ).toBe('42501');
  });

  it("tenant B cannot see A's set, write A's tenant id, or add A's account", async () => {
    const a = await campaignTenant();
    const b = await campaignTenant();
    expect(
      (
        await asApp(
          b.tenantId,
          sql`SELECT channel_account_id FROM campaign_channel_accounts WHERE campaign_id = ${a.campaignId}`,
        )
      ).rows,
    ).toEqual([]);
    expect(
      await sqlState(
        asApp(
          b.tenantId,
          sql`INSERT INTO campaign_channel_accounts (tenant_id, campaign_id, channel_account_id)
          VALUES (${a.tenantId}, ${a.campaignId}, ${a.account2Id})`,
        ),
      ),
    ).toBe('42501');
    expect(
      await sqlState(
        asApp(
          b.tenantId,
          sql`INSERT INTO campaign_channel_accounts (tenant_id, campaign_id, channel_account_id)
          VALUES (${b.tenantId}, ${b.campaignId}, ${a.account2Id})`,
        ),
      ),
    ).toBe('23503');
    expect(await setOf(a)).toEqual([{ campaignId: a.campaignId, channelAccountId: a.accountId }]);
  });

  it('a fresh connection without tenant context fails (42704)', async () => {
    expect(
      await sqlState(onFreshConnection((q) => q('SELECT 1 FROM campaign_channel_accounts'))),
    ).toBe('42704');
  });

  it('TRUNCATE is denied (42501)', async () => {
    const t = await campaignTenant();
    expect(await sqlState(asApp(t.tenantId, sql`TRUNCATE campaign_channel_accounts`))).toBe(
      '42501',
    );
  });
});

describe('campaign_channel_accounts for other roles', () => {
  const select = 'SELECT 1 FROM campaign_channel_accounts';
  const insert = (t: Fixture) =>
    `INSERT INTO campaign_channel_accounts (tenant_id, campaign_id, channel_account_id)
    VALUES ('${t.tenantId}', '${t.campaignId}', '${t.account2Id}')`;

  it('spa_platform cannot SELECT or INSERT', async () => {
    const t = await campaignTenant();
    for (const statement of [select, insert(t)]) {
      expect(
        await sqlState(withPlatformTenant(t.tenantId, (tx) => tx.execute(sql.raw(statement)))),
      ).toBe('42501');
    }
  });

  it('spa_gateway and spa_relay cannot SELECT or INSERT', async () => {
    const t = await campaignTenant();
    for (const statement of [select, insert(t)]) {
      // Without tenant context, planning the RLS policy can fail with 42704 before the privilege
      // check; either way the role is refused (same pattern as channel-account-branches).
      expect(['42501', '42704']).toContain(
        await sqlState(onGatewayConnection((q) => q(statement))),
      );
      expect(['42501', '42704']).toContain(await sqlState(onRelayConnection((q) => q(statement))));
    }
  });
});
