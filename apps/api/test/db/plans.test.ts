// The global plan catalog as the runtime roles see it (S1-04c, migration 0012; CLAUDE.md
// invariants 1-3): spa_app reads every plan and cannot create, change or delete one (so a tenant
// cannot raise its own limits through the catalog); spa_platform has SELECT, INSERT, UPDATE and
// DELETE, without any tenant context (plans has no tenant_id and no RLS). Catalog and constraint
// checks as the owner: test/db/plans.test.sql. Rows written here use fresh codes and are deleted.
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { plans } from '../../src/db/schema/index.js';
import { closeDatabase, type Tx, withPlatform, withTenant } from '../../src/platform/db/index.js';
import { sqlState } from '../support/db.js';

const DENIED = '42501';
const freshCode = () => `t_${uuidv7().replaceAll('-', '').slice(-16)}`;
const plan = (code: string) => ({ code, name: 'Gói thử', maxBranches: 2, maxUsers: 10 });
/** Any tenant context: the catalog is not tenant-scoped. */
const asApp = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(uuidv7(), fn);

afterAll(async () => {
  await closeDatabase();
});

describe('plans as spa_platform (Super Admin)', () => {
  it('creates, reads, updates and deletes a plan without a tenant context', async () => {
    const code = freshCode();
    const [created] = await withPlatform((tx) =>
      tx.insert(plans).values(plan(code)).returning({ id: plans.id, features: plans.features }),
    );
    expect(created!.features).toEqual([]);
    await withPlatform((tx) =>
      tx
        .update(plans)
        .set({ maxBranches: 5, features: ['inventory'], active: false })
        .where(eq(plans.code, code)),
    );
    expect(
      await withPlatform((tx) =>
        tx
          .select({
            maxBranches: plans.maxBranches,
            features: plans.features,
            active: plans.active,
          })
          .from(plans)
          .where(eq(plans.code, code)),
      ),
    ).toEqual([{ maxBranches: 5, features: ['inventory'], active: false }]);
    // Visible to every tenant, unchanged.
    expect(
      await asApp((tx) => tx.select({ id: plans.id }).from(plans).where(eq(plans.code, code))),
    ).toEqual([{ id: created!.id }]);
    await withPlatform((tx) => tx.delete(plans).where(eq(plans.code, code)));
    expect(await asApp((tx) => tx.select().from(plans).where(eq(plans.code, code)))).toEqual([]);
  });

  it('is refused TRUNCATE (42501)', async () => {
    expect(await sqlState(withPlatform((tx) => tx.execute(sql`TRUNCATE plans`)))).toBe(DENIED);
  });
});

describe('plans as spa_app (read only)', () => {
  it('reads, but cannot insert, update or delete (42501); the row is unchanged', async () => {
    const code = freshCode();
    await withPlatform((tx) => tx.insert(plans).values(plan(code)));
    try {
      const read = () =>
        asApp((tx) =>
          tx
            .select({ maxBranches: plans.maxBranches, maxUsers: plans.maxUsers })
            .from(plans)
            .where(eq(plans.code, code)),
        );
      const before = await read();
      expect(before).toEqual([{ maxBranches: 2, maxUsers: 10 }]);
      // Thunks, run one at a time: no rejection is left unobserved.
      const attempts = [
        () => asApp((tx) => tx.insert(plans).values(plan(freshCode()))),
        () => asApp((tx) => tx.update(plans).set({ maxBranches: 999 }).where(eq(plans.code, code))),
        () => asApp((tx) => tx.execute(sql`UPDATE plans SET max_users = 999`)),
        () => asApp((tx) => tx.delete(plans).where(eq(plans.code, code))),
        () => asApp((tx) => tx.execute(sql`TRUNCATE plans`)),
      ];
      for (const attempt of attempts) expect(await sqlState(attempt())).toBe(DENIED);
      expect(await read()).toEqual(before);
    } finally {
      await withPlatform((tx) => tx.delete(plans).where(eq(plans.code, code)));
    }
  });
});
