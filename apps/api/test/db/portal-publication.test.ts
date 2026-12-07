import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { portalBranches, portalServices, portalSettings } from '../../src/db/schema/index.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

describe('S10-03a portal publication as spa_app', () => {
  it('supports Drizzle inserts, reads and allowed updates while protecting identity and tenant rows', async () => {
    const a = await createTestTenant('Portal A');
    const b = await createTestTenant('Portal B');
    const user = uuidv7();
    const branch = uuidv7();
    const service = uuidv7();
    await withTenant(a, async (tx) => {
      await tx.execute(sql`INSERT INTO users (id,tenant_id,full_name,email)
        VALUES (${user},${a},'Portal staff',${`${user}@example.test`})`);
      await tx.execute(
        sql`INSERT INTO branches (id,tenant_id,name) VALUES (${branch},${a},'Portal branch')`,
      );
      await tx.execute(sql`INSERT INTO services (id,tenant_id,name,duration_minutes)
        VALUES (${service},${a},'Portal service',60)`);
      await tx
        .insert(portalSettings)
        .values({ tenantId: a, displayName: 'Portal', updatedBy: user });
      await tx.insert(portalBranches).values({ tenantId: a, branchId: branch, updatedBy: user });
      await tx.insert(portalServices).values({ tenantId: a, serviceId: service, updatedBy: user });
      expect(await tx.select().from(portalSettings)).toEqual([
        expect.objectContaining({
          tenantId: a,
          enabled: false,
          showPrices: false,
          primaryColor: '#b6457f',
          clinicalDefaultPhotosVisible: true,
          clinicalDefaultNotesVisible: false,
          version: 1,
        }),
      ]);
      expect(await tx.select().from(portalBranches)).toEqual([
        expect.objectContaining({ branchId: branch, published: false, version: 1 }),
      ]);
      expect(await tx.select().from(portalServices)).toEqual([
        expect.objectContaining({ serviceId: service, published: false, version: 1 }),
      ]);
      expect(
        await tx
          .update(portalSettings)
          .set({ enabled: true, displayName: 'Published', version: 2 })
          .returning(),
      ).toEqual([expect.objectContaining({ enabled: true, displayName: 'Published', version: 2 })]);
      expect(
        await tx
          .update(portalBranches)
          .set({
            published: true,
            publicPhoneE164: '+84901234567',
            zaloUrl: 'https://zalo.me/0901234567',
            sortOrder: 1,
          })
          .returning(),
      ).toEqual([expect.objectContaining({ published: true, sortOrder: 1 })]);
      expect(
        await tx
          .update(portalServices)
          .set({ published: true, publicDescription: 'Public', sortOrder: 2 })
          .returning(),
      ).toEqual([
        expect.objectContaining({ published: true, publicDescription: 'Public', sortOrder: 2 }),
      ]);
    });

    await withTenant(b, async (tx) => {
      for (const table of [portalSettings, portalBranches, portalServices]) {
        expect(await tx.select().from(table).where(eq(table.tenantId, a))).toEqual([]);
        expect(
          await tx.update(table).set({ version: 3 }).where(eq(table.tenantId, a)).returning(),
        ).toEqual([]);
      }
    });

    for (const table of ['portal_settings', 'portal_branches', 'portal_services']) {
      const forbidden = [
        `UPDATE ${table} SET tenant_id = tenant_id`,
        `UPDATE ${table} SET created_at = created_at`,
        `DELETE FROM ${table}`,
      ];
      if (table === 'portal_branches') forbidden.push(`UPDATE ${table} SET branch_id = branch_id`);
      if (table === 'portal_services')
        forbidden.push(`UPDATE ${table} SET service_id = service_id`);
      for (const statement of forbidden) {
        expect(await sqlState(withTenant(a, (tx) => tx.execute(sql.raw(statement))))).toBe('42501');
      }
    }
  });
});
