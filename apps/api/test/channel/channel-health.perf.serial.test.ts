// S2-12b: container benchmark for 300 account health pages; runs in the serial Vitest project.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { ChannelHealthService } from '../../src/modules/channel/channel-health.service.js';
import { verifiedScope, type ScopeAccess } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { signedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const count = 300;
/** Nearest-rank percentile of a copy; the measured arrays are never reordered. */
const percentile = (times: readonly number[], p: number) =>
  [...times].sort((a, b) => a - b)[Math.ceil(times.length * p) - 1]!;
let tenantId!: string;
let service!: ChannelHealthService;
let access!: ScopeAccess;

beforeAll(async () => {
  tenantId = await createTestTenant(`Health perf ${uuidv7()}`);
  // channel_accounts.created_by references users: a real user of this tenant.
  const { userId } = await signedIn(tenantId, `Health perf owner ${uuidv7()}`);
  const branchId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: `Health perf ${branchId}` });
    for (let i = 0; i < count; i++) {
      const made = await createChannelAccount(
        tx,
        { tenantId, branchId, kind: 'zalo_personal', createdBy: userId },
        count,
      );
      if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
    }
    // 10 rows per account: 5 leave `connected` 1..5 h ago, 5 leave it 26..30 h ago.
    await tx.execute(sql`INSERT INTO channel_account_status_events
        (id, tenant_id, channel_account_id, from_state, to_state, at)
      SELECT gen_random_uuid(), ${tenantId}, a.id, 'connected', 'disconnected',
        now() - CASE WHEN g.n <= 5 THEN make_interval(hours => g.n)
                     ELSE make_interval(hours => 20 + g.n) END
      FROM channel_accounts a CROSS JOIN generate_series(1, 10) AS g(n)
      WHERE a.tenant_id = ${tenantId} AND a.branch_id = ${branchId}`);
  });
  // Fixed clock taken after seeding, so every window boundary is stable for the whole run.
  const asOf = new Date();
  service = new ChannelHealthService(() => asOf);
  access = {
    userId,
    scope: verifiedScope({ all: true, branchIds: [], assigned: false, own: false }),
  };
}, 120_000);
afterAll(async () => {
  await closeDatabase();
});

describe('channel health p95 (serial container benchmark)', () => {
  it('keeps page reads under 300 ms and counts 1,500 drops over 300 accounts', async () => {
    for (let i = 0; i < 3; i++) await service.health(tenantId, access, { limit: '100' });
    const singles: number[] = [];
    for (let i = 0; i < 30; i++) {
      const start = performance.now();
      await service.health(tenantId, access, { limit: '100' });
      singles.push(performance.now() - start);
    }
    const traversals: number[] = [];
    for (let i = 0; i < 30; i++) {
      let cursor: string | undefined;
      let pages = 0;
      let accounts = 0;
      let drops = 0;
      const start = performance.now();
      do {
        const page = await service.health(tenantId, access, {
          limit: '100',
          ...(cursor ? { cursor } : {}),
        });
        pages++;
        accounts += page.items.length;
        drops += page.items.reduce((sum, item) => sum + item.drops24h, 0);
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      traversals.push(performance.now() - start);
      expect({ pages, accounts, drops }).toEqual({ pages: 3, accounts: count, drops: 1500 });
    }
    const singleP95 = percentile(singles, 0.95);
    console.info(
      'channel health ms',
      JSON.stringify({
        singleP50: percentile(singles, 0.5),
        singleP95,
        traversalP50: percentile(traversals, 0.5),
        traversalP95: percentile(traversals, 0.95),
      }),
    );
    expect(singleP95).toBeLessThan(300);
  }, 120_000);
});
