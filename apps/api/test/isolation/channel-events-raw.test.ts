// S2-05a, migration 0034: spa_app's eight-column INSERT contract and tenant isolation.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branches, users } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { sqlState } from '../support/db.js';

async function fixture() {
  const tenantId = await createTestTenant('Raw events');
  const branchId = uuidv7();
  const userId = uuidv7();
  const accountId = uuidv7();
  const id = uuidv7();
  const ms = Date.now();
  const streamId = `${ms}-0`;
  const streamAt = new Date(ms).toISOString();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: `Raw ${branchId}` });
    await tx.insert(users).values({
      id: userId,
      tenantId,
      fullName: 'Owner',
      email: `${userId}@spa.vn`,
    });
    expect(
      await createChannelAccount(
        tx,
        { id: accountId, tenantId, branchId, kind: 'zalo_personal', createdBy: userId },
        1,
      ),
    ).toEqual({ ok: true, id: accountId });
  });
  return { tenantId, accountId, id, ms, streamId, streamAt };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));
const insert = (a: Fixture, tenantId = a.tenantId) => sql`
  INSERT INTO channel_events_raw
    (channel_account_id,event_type,external_event_id,id,payload,stream_at,stream_id,tenant_id)
  VALUES (${a.accountId},'message','external',${a.id},'{"text":"raw"}'::jsonb,
    ${a.streamAt}::timestamptz,${a.streamId},${tenantId})
  ON CONFLICT DO NOTHING RETURNING id`;
const read = (a: Fixture) =>
  asApp(a.tenantId, sql`SELECT * FROM channel_events_raw WHERE id=${a.id}`);

afterAll(closeDatabase);

describe('channel_events_raw as spa_app', () => {
  it('inserts eight columns, reads server time and ignores a duplicate raw write', async () => {
    const a = await fixture();
    expect((await asApp(a.tenantId, insert(a))).rows).toHaveLength(1);
    const rows = (await read(a)).rows;
    expect(rows).toHaveLength(1);
    expect(Date.parse(String(rows[0]?.stream_at))).toBe(a.ms);
    expect(Number.isFinite(Date.parse(String(rows[0]?.created_at)))).toBe(true);
    expect((await asApp(a.tenantId, insert(a))).rows).toHaveLength(0);
    const count = await asApp(a.tenantId, sql`SELECT count(*)::int AS n FROM channel_events_raw`);
    expect(count.rows[0]?.n).toBe(1);
  });

  it('accepts previous-month backlog with a 20-digit Redis sequence', async () => {
    const a = await fixture();
    const now = new Date(a.ms);
    const ms = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 1;
    const raw = {
      ...a,
      ms,
      streamId: `${ms}-18446744073709551615`,
      streamAt: new Date(ms).toISOString(),
    };
    expect((await asApp(a.tenantId, insert(raw))).rows).toHaveLength(1);
    expect(Date.parse(String((await read(a)).rows[0]?.stream_at))).toBe(ms);
    expect((await asApp(a.tenantId, insert(raw))).rows).toHaveLength(0);
  });

  it('refuses client-stamped created_at', async () => {
    const a = await fixture();
    expect(
      await sqlState(
        asApp(
          a.tenantId,
          sql`INSERT INTO channel_events_raw
      (channel_account_id,event_type,external_event_id,id,payload,stream_at,stream_id,tenant_id,created_at)
      VALUES (${a.accountId},'message',NULL,${a.id},'{}',${a.streamAt}::timestamptz,
        ${a.streamId},${a.tenantId},now())`,
        ),
      ),
    ).toBe('42501');
    expect((await read(a)).rows).toHaveLength(0);
  });

  it.each(['UPDATE', 'DELETE', 'TRUNCATE'] as const)(
    'refuses %s and preserves data',
    async (operation) => {
      const a = await fixture();
      await asApp(a.tenantId, insert(a));
      const statements = {
        UPDATE: sql`UPDATE channel_events_raw SET event_type='recall' WHERE id=${a.id}`,
        DELETE: sql`DELETE FROM channel_events_raw WHERE id=${a.id}`,
        TRUNCATE: sql`TRUNCATE channel_events_raw`,
      };
      expect(await sqlState(asApp(a.tenantId, statements[operation]))).toBe('42501');
      expect((await read(a)).rows[0]?.event_type).toBe('message');
    },
  );

  it('refuses direct partition reads', async () => {
    const a = await fixture();
    await asApp(a.tenantId, insert(a));
    const date = new Date(a.ms);
    const name = `channel_events_raw_y${date.getUTCFullYear()}m${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
    expect(await sqlState(asApp(a.tenantId, sql`SELECT * FROM ${sql.identifier(name)}`))).toBe(
      '42501',
    );
  });

  it('hides A from B and rejects an INSERT claiming B in context A', async () => {
    const a = await fixture();
    const b = await fixture();
    await asApp(a.tenantId, insert(a));
    const rows = await asApp(
      b.tenantId,
      sql`SELECT count(*)::int AS n FROM channel_events_raw WHERE tenant_id=${a.tenantId}`,
    );
    expect(rows.rows[0]?.n).toBe(0);
    expect(await sqlState(asApp(a.tenantId, insert({ ...a, id: uuidv7() }, b.tenantId)))).toBe(
      '42501',
    );
  });

  it('refuses an uncovered future month', async () => {
    const a = await fixture();
    const ms = Date.parse('2199-01-01T00:00:00Z');
    expect(
      await sqlState(
        asApp(
          a.tenantId,
          insert({ ...a, ms, streamId: `${ms}-0`, streamAt: new Date(ms).toISOString() }),
        ),
      ),
    ).toBe('23514');
  });

  it('refuses platform reads', async () => {
    const a = await fixture();
    await asApp(a.tenantId, insert(a));
    expect(
      await sqlState(
        withPlatformTenant(a.tenantId, (tx) =>
          tx.execute(sql`SELECT 1 FROM public.channel_events_raw WHERE tenant_id = ${a.tenantId}`),
        ),
      ),
    ).toBe('42501');
  });
});
