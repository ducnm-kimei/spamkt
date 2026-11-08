// S3-03b, migration 0045: real spa_app grants and FORCE RLS.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branches,
  users,
  customers,
  customerTagDefs,
  customerTags,
  customerFieldDefs,
} from '../../src/db/schema/index.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { sqlState } from '../support/db.js';

const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));
const tables = [
  'customer_tag_defs',
  'customer_tags',
  'customer_field_defs',
  'customer_notes',
] as const;

async function fixture() {
  const tenantId = await createTestTenant('Customer tags fields notes');
  const branchId = uuidv7();
  const userId = uuidv7();
  const customerId = uuidv7();
  const tagId = uuidv7();
  const fieldId = uuidv7();
  const noteId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Branch' });
    await tx.insert(users).values({ id: userId, tenantId, fullName: 'User', email: 'user@spa.vn' });
    await tx.insert(customers).values({
      id: customerId,
      tenantId,
      primaryBranchId: branchId,
      source: 'manual',
    });
    await tx.insert(customerTagDefs).values({ id: tagId, tenantId, name: 'VIP', color: 'rose' });
    await tx.insert(customerTags).values({ tenantId, customerId, tagId, createdBy: userId });
    await tx.insert(customerFieldDefs).values({
      id: fieldId,
      tenantId,
      key: 'nickname',
      label: 'Nickname',
      type: 'text',
    });
    const note =
      await tx.execute(sql`INSERT INTO customer_notes (id,tenant_id,customer_id,author_user_id,body)
      VALUES (${noteId},${tenantId},${customerId},${userId},'Note')`);
    expect(note.rowCount).toBe(1);
    expect(await tx.select().from(customerTagDefs)).toHaveLength(1);
    expect(await tx.select().from(customerTags)).toHaveLength(1);
    expect(await tx.select().from(customerFieldDefs)).toHaveLength(1);
  });
  return { tenantId, userId, customerId, tagId, fieldId, noteId };
}

afterAll(closeDatabase);

describe('customer tags fields notes as spa_app', () => {
  it('inserts and reads four tables and allows exactly the granted updates and tag deletion', async () => {
    const a = await fixture();
    for (const table of tables) {
      const rows = await asApp(a.tenantId, sql`SELECT * FROM ${sql.identifier(table)}`);
      expect(rows.rows).toHaveLength(1);
    }
    for (const statement of [
      sql`UPDATE customer_tag_defs SET name = 'Changed', color = 'teal', archived_at = now(), updated_at = now()`,
      sql`UPDATE customer_field_defs SET label = 'Changed', options = NULL, sort_order = 2, archived_at = now(), version = 2, updated_at = now()`,
      sql`UPDATE customer_notes SET deleted_at = now(), updated_at = now()`,
      sql`DELETE FROM customer_tags`,
    ]) {
      expect((await asApp(a.tenantId, statement)).rowCount).toBe(1);
    }
  });
  it.each(['created_at', 'deleted_at', 'updated_at'] as const)(
    'cannot INSERT customer_notes.%s',
    async (column) => {
      const a = await fixture();
      const denied = asApp(
        a.tenantId,
        sql`INSERT INTO customer_notes
          (id,tenant_id,customer_id,author_user_id,body,${sql.identifier(column)})
          VALUES (${uuidv7()},${a.tenantId},${a.customerId},${a.userId},'Note',now())`,
      );
      expect(await sqlState(denied)).toBe('42501');
    },
  );

  it.each(['created_at', 'deleted_at', 'updated_at'] as const)(
    'cannot INSERT customer_notes.%s',
    async (column) => {
      const a = await fixture();
      expect(
        await sqlState(
          asApp(
            a.tenantId,
            sql`INSERT INTO customer_notes
      (id,tenant_id,customer_id,author_user_id,body,${sql.identifier(column)})
      VALUES (${uuidv7()},${a.tenantId},${a.customerId},${a.userId},'Note',now())`,
          ),
        ),
      ).toBe('42501');
    },
  );
  it.each([
    ['customer_tag_defs', 'tenant_id'],
    ['customer_tags', 'tag_id'],
    ['customer_tags', 'created_by'],
    ['customer_field_defs', 'key'],
    ['customer_field_defs', 'type'],
    ['customer_notes', 'body'],
    ['customer_notes', 'customer_id'],
  ] as const)('cannot UPDATE %s.%s', async (table, column) => {
    const a = await fixture();
    const denied = asApp(
      a.tenantId,
      sql`UPDATE ${sql.identifier(table)} SET ${sql.identifier(column)} = ${sql.identifier(column)}`,
    );
    expect(await sqlState(denied)).toBe('42501');
  });
  it.each(['customer_tag_defs', 'customer_field_defs', 'customer_notes'] as const)(
    'cannot DELETE %s',
    async (table) => {
      const a = await fixture();
      const denied = asApp(a.tenantId, sql`DELETE FROM ${sql.identifier(table)}`);
      expect(await sqlState(denied)).toBe('42501');
    },
  );

  it.each(tables)('%s hides A from B and rejects A inserts in context B', async (table) => {
    const a = await fixture();
    const b = await fixture();
    const hidden = await asApp(
      b.tenantId,
      sql`SELECT * FROM ${sql.identifier(table)} WHERE tenant_id = ${a.tenantId}`,
    );
    expect(hidden.rows).toHaveLength(0);
    const inserts = {
      customer_tag_defs: sql`INSERT INTO customer_tag_defs (id,tenant_id,name,color) VALUES (${uuidv7()},${a.tenantId},'Other','rose')`,
      customer_tags: sql`INSERT INTO customer_tags (tenant_id,customer_id,tag_id,created_by) VALUES (${a.tenantId},${a.customerId},${a.tagId},${a.userId})`,
      customer_field_defs: sql`INSERT INTO customer_field_defs (id,tenant_id,key,label,type) VALUES (${uuidv7()},${a.tenantId},'other_key','Other','text')`,
      customer_notes: sql`INSERT INTO customer_notes (id,tenant_id,customer_id,author_user_id,body) VALUES (${uuidv7()},${a.tenantId},${a.customerId},${a.userId},'Other')`,
    };
    expect(await sqlState(asApp(b.tenantId, inserts[table]))).toBe('42501');
  });
  it('rejects a tag from A on a customer of B', async () => {
    const a = await fixture();
    const b = await fixture();
    const denied = asApp(
      b.tenantId,
      sql`INSERT INTO customer_tags (tenant_id,customer_id,tag_id,created_by)
        VALUES (${b.tenantId},${b.customerId},${a.tagId},${b.userId})`,
    );
    expect(await sqlState(denied)).toBe('23503');
  });
});
