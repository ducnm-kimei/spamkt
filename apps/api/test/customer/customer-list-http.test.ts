// S3-10a: real HTTP, real RLS/permissions, full-phone-only search and response/log leak scans.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { customerListSchema, type CustomerList } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  branches,
  customerIdentities,
  customers,
  customerTagDefs,
  customerTags,
  roles,
  rolePermissions,
  userBranchRoles,
} from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { CustomerService } from '../../src/modules/customer/customer.service.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import {
  codeOf,
  config,
  json,
  signedIn,
  type Server,
  type SignedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const host = `customer-${uuidv7()}.spa.localhost`;
const foreignHost = `customer-foreign-${uuidv7()}.spa.localhost`;
const logs: string[] = [];
type Key = 'owner' | 'mgrB' | 'saleB' | 'ktvB' | 'doctor' | 'custom' | 'ownerT2';
let actors: Record<Key, SignedIn>;
let server: Server;
let ta: string;
let tb: string;
const [B, C, F, kB, kC, kSale, kDisplay, kNumber, kMerged, kForeign, tag1, tag2, foreignTag] =
  Array.from({ length: 13 }, () => uuidv7()) as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
const liveIds = [kB, kC, kSale, kDisplay, kNumber];
const fullNumbers = ['0912345678', '+84912345678', '0987654321'];
async function call(key: Key, query = '') {
  const reply = await send(
    server.port,
    'GET',
    `${key === 'ownerT2' ? foreignHost : host}:${server.port}`,
    `/customers${query ? `?${query}` : ''}`,
    { lines: [['authorization', `Bearer ${actors[key].token}`]] },
  );
  if (key === 'saleB' || key === 'ktvB') {
    for (const number of fullNumbers) expect(reply.text).not.toContain(number);
  }
  if (reply.status === 200) {
    const body = customerListSchema.parse(json(reply.text));
    for (const item of body.items) expect(item.phone).not.toBe('+84912345678');
    expect(reply.headers['cache-control']).toBe('no-store');
  }
  return reply;
}
async function list(key: Key, query = ''): Promise<CustomerList> {
  const reply = await call(key, query);
  expect(reply.status, reply.text).toBe(200);
  return customerListSchema.parse(json(reply.text));
}
const ids = async (key: Key, query = '') => (await list(key, query)).items.map((r) => r.id).sort();
const search = (q: string) => `q=${encodeURIComponent(q)}`;
const service = uuidv7();
/** S15-06b (ADR 0003 M6): branch membership through a cancelled appointment at `branchId`. */
const appointmentsAt = (tx: Tx, branchId: string, customerIds: readonly string[]) =>
  tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      starts_at, ends_at, blocked_until, status, source, created_by)
    SELECT gen_random_uuid(), ${ta}, c, ${branchId}, ${service}, now() + interval '1 day',
      now() + interval '1 day 30 minutes', now() + interval '1 day 30 minutes', 'cancelled',
      'staff', ${actors.owner.userId}
      FROM unnest(${sql.param(customerIds)}::uuid[]) AS c`);

beforeAll(async () => {
  [ta, tb] = [await createTestTenant(), await createTestTenant()];
  const entries: [Key, SignedIn][] = [];
  for (const key of ['owner', 'mgrB', 'saleB', 'ktvB', 'doctor', 'custom', 'ownerT2'] as const)
    entries.push([key, await signedIn(key === 'ownerT2' ? tb : ta, `Staff ${key}`)]);
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  await withTenant(ta, async (tx) => {
    await tx
      .insert(branches)
      .values([B, C].map((id) => ({ id, tenantId: ta, name: id === B ? 'Branch B' : 'Branch C' })));
    const roleIds = await seedSystemRoles(tx, ta);
    for (const [key, roleId, branchId] of [
      ['owner', roleIds.owner, null],
      ['mgrB', roleIds.manager, B],
      ['saleB', roleIds.sale, B],
      ['ktvB', roleIds.technician, B],
      ['doctor', roleIds.doctor, null],
    ] as const)
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: ta, userId: actors[key].userId, roleId, branchId });
    const roleId = uuidv7();
    await tx.insert(roles).values({ id: roleId, tenantId: ta, name: 'Chat only' });
    await tx
      .insert(rolePermissions)
      .values({ tenantId: ta, roleId, permissionKey: 'chat.view', scope: 'all' });
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: ta, userId: actors.custom.userId, roleId, branchId: null });
    await tx.insert(customers).values([
      {
        id: kB,
        tenantId: ta,
        source: 'manual',
        fullName: 'Nguyễn Thị Hồng',
        displayName: 'Old name',
        tier: 'vip',
        stage: 'dormant',
      },
      { id: kC, tenantId: ta, source: 'booking', fullName: 'Khach Co So C' },
      { id: kSale, tenantId: ta, source: 'zalo', displayName: '0987654321' },
      { id: kDisplay, tenantId: ta, source: 'zalo', displayName: 'Lan Anh' },
      { id: kNumber, tenantId: ta, source: 'zalo', displayName: '0912345678' },
      {
        id: kMerged,
        tenantId: ta,
        source: 'manual',
        fullName: 'Merged Unique',
      },
    ]);
    await tx.execute(
      sql`UPDATE customers SET merged_into_id = ${kB}, merged_at = now() WHERE id = ${kMerged}`,
    );
    await tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES
      (${ta}, ${kSale}, ${actors.saleB.userId}, 'sale'),
      (${ta}, ${kB}, ${actors.saleB.userId}, 'technician'),
      (${ta}, ${kB}, ${actors.ktvB.userId}, 'technician')`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${service}, ${ta}, 'Treatment', 30, 0)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${ta}, ${B}, ${service}), (${ta}, ${C}, ${service})`);
    // Appointments establish each customer's branch membership (ADR 0003 M6).
    await appointmentsAt(tx, B, [kB, kDisplay, kNumber]);
    await appointmentsAt(tx, C, [kC, kSale]);
    await tx.insert(customerTagDefs).values([
      { id: tag1, tenantId: ta, name: 'Alpha', color: 'rose' },
      { id: tag2, tenantId: ta, name: 'Beta', color: 'sky' },
    ]);
    await tx.insert(customerTags).values([
      { tenantId: ta, customerId: kB, tagId: tag1, createdBy: actors.owner.userId },
      { tenantId: ta, customerId: kC, tagId: tag2, createdBy: actors.owner.userId },
    ]);
  });
  await withTenant(tb, async (tx) => {
    await tx.insert(branches).values({ id: F, tenantId: tb, name: 'Foreign' });
    const roleIds = await seedSystemRoles(tx, tb);
    await tx.insert(userBranchRoles).values({
      tenantId: tb,
      userId: actors.ownerT2.userId,
      roleId: roleIds.owner,
      branchId: null,
    });
    await tx.insert(customers).values({
      id: kForeign,
      tenantId: tb,
      source: 'manual',
      fullName: 'Foreign',
    });
    await tx
      .insert(customerTagDefs)
      .values({ id: foreignTag, tenantId: tb, name: 'Foreign', color: 'rose' });
  });
  const app = await createApp(
    config,
    createLogger('debug', { write: (line: string) => void logs.push(line) }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => ((req.headers.host ?? '').startsWith(foreignHost) ? tb : ta),
      },
    },
  );
  const crypto = app.get(CryptoService);
  await withTenant(ta, async (tx) => {
    await crypto.initialize(tx, ta);
    const index = await crypto.blindIndex(tx, ta, new Sensitive('+84912345678'), 'phone');
    expect(index).not.toBeNull();
    await tx.insert(customerIdentities).values({
      id: uuidv7(),
      tenantId: ta,
      customerId: kB,
      kind: 'phone',
      value: '+84912345678',
      valueBidx: Buffer.from(index!, 'hex'),
    });
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('GET /customers', () => {
  it('four permission cases: all, branch membership, any assignment, doctor and tenant isolation', async () => {
    expect(await ids('owner')).toEqual([...liveIds].sort());
    // S15-06a (ADR 0003 M6): Quản lý holds customer.view at all, so every customer of the tenant.
    expect(await ids('mgrB')).toEqual([...liveIds].sort());
    expect(await ids('saleB')).toEqual([kB, kSale].sort());
    expect(await ids('doctor')).toEqual([...liveIds].sort());
    expect(await ids('ktvB')).toEqual([kB]);
    const denied = await call('custom');
    expect(codeOf(denied)).toBe('403 PERMISSION_DENIED');
    expect(denied.text).not.toContain('Hồng');
    expect(await ids('mgrB', `branchIds=${C}`)).toEqual([kC, kSale].sort());
    expect(await ids('mgrB')).not.toContain(kForeign);
    expect(await ids('saleB', `branchIds=${B}`)).toEqual([kB]);
    expect(await ids('ownerT2')).toEqual([kForeign]);
    expect(await ids('owner')).not.toContain(kForeign);
  });
  it('serializes createdAt from a raw SQL timestamptz string', async () => {
    const [raw] = await withTenant(
      ta,
      async (tx) =>
        (
          await tx.execute<{ createdAt: string }>(
            sql`SELECT created_at AS "createdAt" FROM customers WHERE id = ${kB}`,
          )
        ).rows,
    );
    expect(typeof raw!.createdAt).toBe('string');
    const page = await list('owner', search('hong'));
    expect(page.items[0]!.createdAt).toBe(new Date(raw!.createdAt).toISOString());
  });
  it('excludes merged customers even by exact name', async () => {
    expect(await ids('owner', search('Merged Unique'))).toEqual([]);
  });
  it.each(['hong', 'nguyen', 'HỒNG', 'Hồng'])('finds folded word starts: %s', async (q) => {
    expect(await ids('owner', search(q))).toEqual([kB]);
  });
  it('finds the Zalo alias by any word, never by a phone number typed into it (S29-01)', async () => {
    const set = (nickname: string | null) =>
      withTenant(ta, (tx) =>
        tx.execute(sql`UPDATE customers SET nickname = ${nickname} WHERE id = ${kDisplay}`),
      );
    await set('KH3682\tVũ Khánh 0354 599 495 Bưởi');
    try {
      for (const q of ['KH3682', 'vu khanh', 'khánh', 'buoi', 'anh'])
        expect(await ids('owner', search(q))).toEqual([kDisplay]);
      for (const q of ['0354', '599', '495']) expect(await ids('owner', search(q))).toEqual([]);
      // A code right before a phone, and a phone glued to a word.
      await set('KH3682 0354 599 495 Linh0912 345 678');
      expect(await ids('owner', search('KH3682'))).toEqual([kDisplay]);
      for (const q of ['0354', '345', '678']) expect(await ids('owner', search(q))).toEqual([]);
      // Glued to a word and not starting with 0 (the alias is shown masked).
      for (const name of ['Linh84912 345 678', 'Linh84912.345.678', 'Linh912 345 678']) {
        await set(name);
        for (const q of ['linh8', 'linh9', 'linh84912 3', '345', '678'])
          expect(await ids('owner', search(q))).toEqual([]);
      }
      await set('KH10912 345 678');
      for (const q of ['kh1', 'KH10912', '345']) expect(await ids('owner', search(q))).toEqual([]);
      // A cut must never start in the middle of a phone and keep its first digits.
      for (const name of [
        'Linh 912 345 078 0987 654 321',
        'Linh 912 345 078 - 12/05/1990',
        'Linh +84 912 045 678 0987 654 321',
      ]) {
        await set(name);
        for (const q of ['linh 9', 'linh 912', '912', '345'])
          expect(await ids('owner', search(q))).toEqual([]);
      }
      // Capitals glued to the first digits look like a code: at most those 4 digits are searchable.
      for (const name of [
        'LAN0912 345678',
        'HÀ0912 345678',
        'LAN0912 34 56 78',
        'KH0912.345678',
        'KH0912 345 678',
      ]) {
        await set(name);
        for (const q of ['lan0912 3', 'ha0912 3', 'kh0912 3', 'kh0912.3', '345', '912 3'])
          expect(await ids('owner', search(q))).toEqual([]);
      }
    } finally {
      await set(null);
    }
  });
  it('uses display name fallback and excludes non-word starts', async () => {
    expect(await ids('owner', search('anh'))).toEqual([kDisplay]);
    expect(await ids('owner', search('ong'))).toEqual([]);
    expect(codeOf(await call('owner', search('h')))).toBe('400 BAD_REQUEST');
  });
  it.each(['0912345678', '+84912345678', '0912 345 678'])(
    'finds only the full identity phone: %s',
    async (q) => {
      expect(await ids('owner', search(q))).toEqual([kB]);
      expect(await ids('saleB', search(q))).toEqual([kB]);
      expect(await ids('ktvB', search(q))).toEqual([kB]);
    },
  );
  it.each(['0912345', '345678', '5678', '678', '12ab', '１２ab'])(
    'does not search phone fragments or numeric names: %s',
    async (q) => {
      expect(await ids('owner', search(q))).toEqual([]);
    },
  );
  it('filters tags with OR, source, tier, stage, assignee and scope intersection', async () => {
    expect(await ids('owner', `tagId=${tag1}`)).toEqual([kB]);
    expect(await ids('owner', `tagId=${tag1}&tagId=${tag2}`)).toEqual([kB, kC].sort());
    for (const query of ['source=manual', 'tier=vip', 'stage=dormant'])
      expect(await ids('owner', query)).toEqual([kB]);
    expect(await ids('owner', `assigneeUserId=${actors.saleB.userId}`)).toEqual([kB, kSale].sort());
    expect(await ids('saleB', `assigneeUserId=${actors.ktvB.userId}`)).toEqual([kB]);
    expect(await ids('owner', `tagId=${foreignTag}`)).toEqual([]);
    const page = await list('owner', `tagId=${tag1}`);
    expect(page.items[0]!.tags).toEqual([{ id: tag1, name: 'Alpha', color: 'rose' }]);
    expect(page.items[0]!.saleAssignees).toEqual([]); // technician assignment grants scope but is not a Sale
    expect((await list('saleB', `branchIds=${C}`)).items[0]!.saleAssignees).toEqual([
      { userId: actors.saleB.userId, name: 'Staff saleB' },
    ]);
  });
  it.each(['foo=x', 'tagId=bad', 'limit=51', 'cursor=tampered'])(
    'rejects invalid query: %s',
    async (query) => {
      expect(codeOf(await call('owner', query))).toBe('400 BAD_REQUEST');
    },
  );
  it('rejects bracket branch syntax explicitly', async () => {
    expect(codeOf(await call('owner', `branchIds[]=${B}`))).toBe('400 INVALID_BRANCH_FILTER');
  });
  it('always masks phone, and masks numeric names according to phone permission', async () => {
    for (const key of ['owner', 'mgrB', 'saleB', 'ktvB', 'doctor'] as const) {
      const item = (await list(key, search('hong'))).items[0]!;
      expect(item.phone).toBe('09xx xxx 678');
      expect(item.name).toBe('Nguyễn Thị Hồng');
    }
    expect((await list('saleB', `branchIds=${C}`)).items[0]!.name).toBe('09xx xxx 321');
    expect((await list('owner', `branchIds=${C}&source=zalo`)).items[0]!.name).toBe('0987654321');
  });
  it('labels rows with the customer code, inside customer.view only (S35-01)', async () => {
    const codes = ['KH-HONG', 'KH-TRONG', 'KH-SO', 'KH-LAN'];
    const absent = (text: string) => {
      for (const code of codes) expect(text).not.toContain(code);
    };
    const run = (query: ReturnType<typeof sql>) => withTenant(ta, (tx) => tx.execute(query));
    const row = async (key: Key, id: string) => (await list(key)).items.find((r) => r.id === id);
    await run(sql`UPDATE customers SET customer_code = CASE id WHEN ${kB}::uuid THEN 'KH-HONG'
      WHEN ${kC}::uuid THEN 'KH-TRONG' WHEN ${kSale}::uuid THEN 'KH-SO' ELSE 'KH-LAN' END
      WHERE id IN (${kB}, ${kC}, ${kSale}, ${kDisplay})`);
    await run(sql`UPDATE customers SET full_name = NULL WHERE id = ${kC}`);
    try {
      expect(await row('owner', kB)).toMatchObject({
        name: 'KH-HONG - Nguyễn Thị Hồng',
        avatarName: 'Nguyễn Thị Hồng',
      });
      expect(await row('owner', kC)).toMatchObject({ name: 'KH-TRONG', avatarName: null });
      expect(await row('saleB', kSale)).toMatchObject({
        name: 'KH-SO - 09xx xxx 321',
        avatarName: '09xx xxx 321',
      });
      expect((await row('owner', kSale))!.name).toBe('KH-SO - 0987654321');

      const denied = await call('custom');
      expect(codeOf(denied)).toBe('403 PERMISSION_DENIED');
      absent(denied.text);
      const scoped = await call('saleB');
      expect(scoped.text).not.toContain(kDisplay);
      expect(scoped.text).not.toContain('KH-LAN');
      const foreign = await call('ownerT2');
      expect(foreign.status).toBe(200);
      absent(foreign.text);

      await run(sql`DELETE FROM customer_assignees
        WHERE customer_id = ${kSale} AND user_id = ${actors.saleB.userId}`);
      try {
        const revoked = await call('saleB');
        expect(revoked.status).toBe(200);
        expect(revoked.text).not.toContain(kSale);
        expect(revoked.text).not.toContain('KH-SO');
      } finally {
        await run(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
          VALUES (${ta}, ${kSale}, ${actors.saleB.userId}, 'sale')`);
      }
    } finally {
      await run(sql`UPDATE customers SET full_name = 'Khach Co So C' WHERE id = ${kC}`);
      await run(sql`UPDATE customers SET customer_code = NULL
        WHERE id IN (${kB}, ${kC}, ${kSale}, ${kDisplay})`);
    }
  });
  it('does not log phone query digits or customer names', async () => {
    const before = logs.length;
    await list('owner', search('0912345678'));
    const captured = logs.slice(before).join('\n');
    expect(logs.length).toBeGreaterThan(before);
    for (const text of ['0912345678', '912345678', 'Nguyễn']) expect(captured).not.toContain(text);
  });
  it('keeps microseconds across 30 + 5 rows with no repetition or omission', async () => {
    const pageBranch = uuidv7();
    const fixtureIds = Array.from({ length: 35 }, () => uuidv7());
    await asOwnerTenant(ta, async (client) => {
      await client.query('INSERT INTO branches (id, tenant_id, name) VALUES ($1, $2, $3)', [
        pageBranch,
        ta,
        'Cursor',
      ]);
      for (const [i, id] of fixtureIds.entries())
        await client.query(
          "INSERT INTO customers (id, tenant_id, source, created_at) VALUES ($1, $2, 'manual', '2026-11-01T00:00:00Z'::timestamptz + $3 * interval '1 microsecond')",
          [id, ta, i],
        );
    });
    await withTenant(ta, async (tx) => {
      await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
        VALUES (${ta}, ${pageBranch}, ${service})`);
      await appointmentsAt(tx, pageBranch, fixtureIds);
    });
    const first = await list('owner', `branchIds=${pageBranch}`);
    expect(first.items).toHaveLength(30);
    expect(first.nextCursor).not.toBeNull();
    const second = await list('owner', `branchIds=${pageBranch}&cursor=${first.nextCursor!}`);
    expect(second.items).toHaveLength(5);
    expect(second.nextCursor).toBeNull();
    const combined = [...first.items, ...second.items].map((r) => r.id);
    expect(new Set(combined).size).toBe(35);
    expect([...combined].sort()).toEqual([...fixtureIds].sort());
    expect(combined).toEqual([...fixtureIds].reverse());
    expect(codeOf(await call('owner', `cursor=!${first.nextCursor!}`))).toBe('400 BAD_REQUEST');
  });
  it('returns no phone match when the tenant has no blind-index root', async () => {
    expect(await ids('ownerT2', search('0912345678'))).toEqual([]);
  });
  it('does not let a cached guard grant survive permission revocation in the service', async () => {
    const actor = await signedIn(ta, 'Temporary reader');
    const roleId = uuidv7();
    await withTenant(ta, async (tx) => {
      await tx.insert(roles).values({ id: roleId, tenantId: ta, name: `Temporary ${roleId}` });
      await tx
        .insert(rolePermissions)
        .values({ tenantId: ta, roleId, permissionKey: 'customer.view', scope: 'all' });
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: ta, userId: actor.userId, roleId, branchId: null });
    });
    const request = () =>
      send(server.port, 'GET', `${host}:${server.port}`, '/customers', {
        lines: [['authorization', `Bearer ${actor.token}`]],
      });
    expect((await request()).status).toBe(200);
    await withTenant(ta, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions WHERE role_id = ${roleId}`),
    );
    expect(codeOf(await request())).toBe('403 PERMISSION_DENIED');
    await expect(
      server.app.get(CustomerService).list({ tenantId: ta, userId: actor.userId }, undefined, {}),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
  it('service re-reads current permissions instead of trusting a prior scope', async () => {
    const user = await signedIn(ta, 'Revoked');
    await expect(
      server.app.get(CustomerService).list({ tenantId: ta, userId: user.userId }, undefined, {}),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(
      server.app.get(CustomerService).list({ tenantId: ta, userId: uuidv7() }, undefined, {}),
    ).rejects.toMatchObject({ code: 'AUTH_UNAUTHENTICATED' });
  });
  it('lists customer profiles and preserves assigned access (S15-07a)', async () => {
    const page = await list('owner');
    // Scoped to this file's fixture: the pagination test above leaves 35 more customers in the tenant.
    const mine = page.items.filter((r) => liveIds.includes(r.id));
    expect(mine.map((r) => r.id).sort()).toEqual([...liveIds].sort());
    expect(await ids('saleB')).toEqual([kB, kSale].sort());
  });
});
