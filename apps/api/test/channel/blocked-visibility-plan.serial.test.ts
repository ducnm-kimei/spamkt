// S35-03: the one-conversation visibility read must not get more expensive with the size of the
// tenant. The set of blocked customers starts from the few blocked globalIds, never from every
// customer. Plan shape and row counts only (no wall-clock). Real PostgreSQL, RLS in force.
//
// ANALYZE, the tenant's rows and EXPLAIN share one owner transaction that is rolled back: the
// statistics cannot include the tenant (its rows are uncommitted and ANALYZE holds its lock until
// the transaction ends), as for a tenant newer than the last autoanalyze. No planner setting changes.
import { PLATFORM_BLOCKED_GLOBAL_IDS } from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, conversations, users } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import {
  type ConversationAccess,
  conversationScopeWhere,
} from '../../src/modules/chat/conversation-scope.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const blocked = (i: number) => PLATFORM_BLOCKED_GLOBAL_IDS[i]!;

interface World {
  tenantId: string;
  accountId: string;
  b1: string;
  b2: string;
  me: string;
  other: string;
  nobody: string;
}

async function world(name: string): Promise<World> {
  const tenantId = await createTestTenant(`${name} ${uuidv7()}`);
  const [b1, b2, me, other, nobody] = [uuidv7(), uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  const accountId = await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values([
      { id: b1, tenantId, name: 'B1' },
      { id: b2, tenantId, name: 'B2' },
    ]);
    await tx.insert(users).values(
      [me, other, nobody].map((id) => ({
        id,
        tenantId,
        fullName: 'User',
        email: `${id}@spa.vn`,
        status: 'active' as const,
      })),
    );
    // Created in B1: a trigger links the account to B1 only.
    const account = await createChannelAccount(
      tx,
      { tenantId, branchId: b1, kind: 'zalo_personal', createdBy: me },
      100,
    );
    if (!account.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
    return account.id;
  });
  return { tenantId, accountId, b1, b2, me, other, nobody };
}

interface PlanNode {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  Plans?: PlanNode[];
}

const globalIdLoops = (node: PlanNode): number =>
  (node['Relation Name'] === 'customer_global_ids' ? node['Actual Loops'] : 0) +
  (node.Plans ?? []).reduce((sum, child) => sum + globalIdLoops(child), 0);

let target: World;

beforeAll(async () => {
  // Committed rows of another tenant: the tables are not empty when ANALYZE reads them.
  const ballast = await world('Blocked plan ballast');
  await asOwnerTenant(ballast.tenantId, (client) =>
    client.query(
      `WITH c AS (INSERT INTO customers (id, tenant_id, source, provisional)
         SELECT gen_random_uuid(), $1, 'zalo', true FROM generate_series(1, 500) RETURNING id)
       INSERT INTO customer_global_ids (tenant_id, global_id, customer_id, source_channel_account_id)
       SELECT $1, 'GBALLAST' || row_number() OVER (), id, $2 FROM c LIMIT 50`,
      [ballast.tenantId, ballast.accountId],
    ),
  );
  target = await world('Blocked plan target');
}, 60_000);

describe('blocked-customer check of the one-conversation read', () => {
  it('reads customer_global_ids a fixed number of times in a tenant without statistics', async () => {
    const measured = await asOwnerTenant(target.tenantId, async (client) => {
      await client.query(
        `ANALYZE customers, customer_global_ids, customer_identities, customer_merges,
           channel_contacts, conversations`,
      );
      await client.query(
        `INSERT INTO customers (id, tenant_id, source, provisional)
         SELECT gen_random_uuid(), $1, 'zalo', true FROM generate_series(1, 200)`,
        [target.tenantId],
      );

      /** A provisional customer with a 1-1 conversation in B1. */
      const thread = async (globalIds: string[]): Promise<string> => {
        const customerId = uuidv7();
        const conversationId = uuidv7();
        await client.query(
          `INSERT INTO customers (id, tenant_id, source, provisional)
           VALUES ($1, $2, 'zalo', true)`,
          [customerId, target.tenantId],
        );
        for (const globalId of globalIds)
          await client.query(
            `INSERT INTO customer_global_ids (tenant_id, global_id, customer_id,
               source_channel_account_id)
             VALUES ($1, $2, $3, $4)`,
            [target.tenantId, globalId, customerId, target.accountId],
          );
        await client.query(
          `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
             thread_type, thread_id, status, status_at, last_message_at)
           VALUES ($1, $2, $3, $4, $5, 'user', $6, 'open', now(), now())`,
          [
            conversationId,
            target.tenantId,
            target.b1,
            target.accountId,
            customerId,
            `uid-${uuidv7()}`,
          ],
        );
        return conversationId;
      };
      const plainId = await thread([]);
      const pageId = await thread([blocked(0)]);

      const dialect = new PgDialect();
      const access: ConversationAccess = {
        userId: target.me,
        view: { all: true, branchIds: [], assigned: false, own: false },
        queue: undefined,
        branchFilter: undefined,
      };
      const explain = async (conversationId: string) => {
        const query = dialect.sqlToQuery(
          sql`EXPLAIN (ANALYZE, FORMAT JSON) SELECT ${conversations.id} FROM ${conversations}
            WHERE ${and(eq(conversations.id, conversationId), conversationScopeWhere(access))}
            LIMIT 1`,
        );
        const { rows } = await client.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
          query.sql,
          query.params,
        );
        const plan = rows[0]!['QUERY PLAN'][0]!.Plan;
        return { rows: plan['Actual Rows'], loops: globalIdLoops(plan) };
      };
      const result = { plain: await explain(plainId), page: await explain(pageId) };
      // Nothing is left behind: the helper's COMMIT is then a no-op.
      await client.query('ROLLBACK');
      return result;
    });

    const { plain, page } = measured;
    const numbers = `plain rows=${plain.rows} loops=${plain.loops}, page rows=${page.rows} loops=${page.loops}`;
    expect(plain.rows, numbers).toBe(1);
    expect(page.rows, numbers).toBe(0);
    expect(plain.loops, numbers).toBeLessThanOrEqual(4);
    expect(page.loops, numbers).toBeLessThanOrEqual(4);
  }, 60_000);
});
