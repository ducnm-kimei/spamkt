// S26-02c: avatarUrl on GET /customers and GET /customers/:id over real HTTP (Compose only). The URL
// is a 5-minute signed storage URL of the newest stored Zalo avatar copy of the customer's Zalo
// identities, else null. Never the Zalo source URL or a storage key; permissions are the profile's
// own (403 / 404); the list reads every avatar of a page in one statement.
import { randomBytes, randomInt } from 'node:crypto';
import { customerDetailSchema, customerListSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { customerIdentities } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { CustomerService } from '../../src/modules/customer/customer.service.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { ExportStorage } from '../../src/platform/storage/export-storage.js';
import { MediaStorage } from '../../src/platform/storage/media-storage.js';
import { countStatements } from '../support/count-statements.js';
import { codeOf, config, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  problemOf,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';

const storageConfig = config.storage;
if (storageConfig === undefined) throw new Error('customer avatar tests require storage config');
const signer = new MediaStorage(storageConfig, 'test');
const SIGNED = /X-Amz-Expires=300/;
const FORBIDDEN = [
  'zdn',
  'zadn',
  'dlmd',
  'dlfl',
  'source_url',
  'sourceUrl',
  'storage_key',
  'storageKey',
  'tenants/',
];
const hash = () => uuidv7().replaceAll('-', '');
const uid = () => `av${randomBytes(8).toString('hex')}`;
const SOURCE = (name: string) => `https://s120-ava-talk.zadn.vn/a/${name}.jpg`;

let w: ProfileWorld;
let accB: string;
let accC: string;
const bodies: string[] = [];

type Copy = {
  accountId: string;
  uid: string;
  /** false: a row still without a copy (key NULL). */
  stored?: boolean;
  fetchedAt?: string;
  id?: string;
};
/** A customer created by the real route, with Zalo identities and their channel_avatars rows. */
async function customerWith(copies: Copy[], key: Key = 'owner') {
  const reply = await request(w, key, 'POST', '/customers', { fullName: `Avatar ${uid()}` });
  expect(reply.status, reply.text).toBe(201);
  const id = customerDetailSchema.parse(json(reply.text)).id;
  await withTenant(w.ta, async (tx) => {
    for (const c of copies) {
      const rowId = c.id ?? uuidv7();
      await tx.insert(customerIdentities).values({
        tenantId: w.ta,
        customerId: id,
        kind: 'zalo_uid',
        channelAccountId: c.accountId,
        value: c.uid,
      });
      await tx.execute(sql`INSERT INTO channel_avatars
        (tenant_id, id, channel_account_id, kind, external_id, source_url)
        VALUES (${w.ta}, ${rowId}, ${c.accountId}, 'user', ${c.uid}, ${SOURCE(c.uid)})`);
      if (c.stored === false) continue;
      const storageKey = signer.avatarKey(w.ta, c.accountId, 'user', c.uid, hash());
      await tx.execute(sql`UPDATE channel_avatars SET storage_key = ${storageKey},
        mime_type = 'image/webp', status = 'stored',
        fetched_at = ${c.fetchedAt ?? new Date().toISOString()}::timestamptz WHERE id = ${rowId}`);
    }
  });
  return id;
}
async function detail(key: Key, id: string) {
  const reply = await request(w, key, 'GET', `/customers/${id}`);
  bodies.push(reply.text);
  return reply;
}
async function detailOk(key: Key, id: string) {
  const reply = await detail(key, id);
  expect(reply.status, reply.text).toBe(200);
  return customerDetailSchema.parse(json(reply.text));
}
async function listOk(key: Key, query = '') {
  const reply = await request(w, key, 'GET', `/customers${query}`);
  bodies.push(reply.text);
  expect(reply.status, reply.text).toBe(200);
  return customerListSchema.parse(json(reply.text)).items;
}
const urlFor = (a: string, u: string) => `/tenants/${w.ta}/avatars/${a}/user/${u}/`;

beforeAll(async () => {
  w = await buildProfileWorld('customer-avatar');
  const accounts = (
    await withTenant(w.ta, (tx) =>
      tx.execute<{ id: string; branch_id: string }>(
        sql`SELECT id, branch_id FROM channel_accounts`,
      ),
    )
  ).rows;
  accB = accounts.find((a) => a.branch_id === w.B)!.id;
  accC = accounts.find((a) => a.branch_id === w.C)!.id;
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('avatarUrl on GET /customers/:id (S26-02c)', () => {
  it('signs the stored copy and never exposes the source URL or the key', async () => {
    const u = uid();
    const id = await customerWith([{ accountId: accB, uid: u }]);
    const profile = await detailOk('owner', id);
    expect(profile.avatarUrl).toMatch(SIGNED);
    expect(profile.avatarUrl).toContain('image%2Fwebp');
    expect(profile.avatarUrl).toContain(urlFor(accB, u));
    expect(profile.avatarUrl!.startsWith(new URL(storageConfig.publicEndpoint).origin)).toBe(true);
  });

  it('answers null for a customer with no Zalo identity, no row, or a row without a copy', async () => {
    const none = await customerWith([]);
    const noKey = await customerWith([{ accountId: accB, uid: uid(), stored: false }]);
    expect((await detailOk('owner', none)).avatarUrl).toBeNull();
    expect((await detailOk('owner', noKey)).avatarUrl).toBeNull();
    expect((await detailOk('owner', w.k.kB)).avatarUrl).toBeNull();
  });

  it('picks the newest stored copy of two Zalo uids', async () => {
    const [older, newer] = [uid(), uid()];
    const id = await customerWith([
      { accountId: accB, uid: newer, fetchedAt: '2026-12-02T00:00:00Z' },
      { accountId: accC, uid: older, fetchedAt: '2026-12-01T00:00:00Z' },
    ]);
    expect((await detailOk('owner', id)).avatarUrl).toContain(urlFor(accB, newer));
  });

  it('breaks a fetched_at tie by the lower avatar row id', async () => {
    const [low, high] = [uuidv7(), uuidv7()].sort() as [string, string];
    const [first, second] = [uid(), uid()];
    const at = '2026-12-03T00:00:00Z';
    const id = await customerWith([
      { accountId: accB, uid: first, fetchedAt: at, id: high },
      { accountId: accC, uid: second, fetchedAt: at, id: low },
    ]);
    expect((await detailOk('owner', id)).avatarUrl).toContain(urlFor(accC, second));
  });

  it('prefers the uid with a stored copy over one without a key', async () => {
    const [withKey, without] = [uid(), uid()];
    const id = await customerWith([
      { accountId: accB, uid: without, stored: false },
      { accountId: accC, uid: withKey },
    ]);
    expect((await detailOk('owner', id)).avatarUrl).toContain(urlFor(accC, withKey));
  });

  it('after a merge, the kept customer shows the merged customer avatar and the old id resolves to it', async () => {
    const u = uid();
    const merged = await customerWith([{ accountId: accB, uid: u }]);
    const kept = await customerWith([]);
    // Merge needs a recorded phone duplicate claim: the second add answers 409 PHONE_EXISTS.
    const phone = `091${String(randomInt(0, 10_000_000)).padStart(7, '0')}`;
    const addKept = await request(w, 'owner', 'POST', `/customers/${kept}/phones`, { phone });
    expect(addKept.status, addKept.text).toBe(201);
    const addMerged = await request(w, 'owner', 'POST', `/customers/${merged}/phones`, { phone });
    expect(addMerged.status, addMerged.text).toBe(409);
    expect(codeOf(addMerged)).toBe('409 PHONE_EXISTS');
    const reply = await request(w, 'owner', 'POST', `/customers/${kept}/merge`, {
      mergedCustomerId: merged,
      keptVersion: 1,
      mergedVersion: 1,
    });
    expect(reply.status, reply.text).toBe(200);
    // The write route's own answer carries no avatar by design.
    expect(customerDetailSchema.parse(json(reply.text)).avatarUrl).toBeNull();
    const viaKept = await detailOk('owner', kept);
    expect(viaKept.avatarUrl).toContain(urlFor(accB, u));
    const viaMerged = await detailOk('owner', merged);
    expect(viaMerged.id).toBe(kept);
    expect(viaMerged.avatarUrl).toContain(urlFor(accB, u));
  });

  it('PATCH answers avatarUrl null even when a copy is stored', async () => {
    const id = await customerWith([{ accountId: accB, uid: uid() }]);
    expect((await detailOk('owner', id)).avatarUrl).toMatch(SIGNED);
    const reply = await request(w, 'owner', 'PATCH', `/customers/${id}`, {
      version: 1,
      fullName: 'Avatar renamed',
    });
    expect(reply.status, reply.text).toBe(200);
    expect(customerDetailSchema.parse(json(reply.text)).avatarUrl).toBeNull();
  });

  it('keeps the profile permissions: 200 in scope, 403 without customer.view, 404 out of scope or in another tenant', async () => {
    const own = await customerWith([{ accountId: accB, uid: uid() }], 'saleB');
    const others = await customerWith([{ accountId: accB, uid: uid() }], 'owner');
    expect((await detailOk('saleB', own)).avatarUrl).toMatch(SIGNED);
    expect((await detailOk('owner', others)).avatarUrl).toMatch(SIGNED);
    const outOfScope = await detail('saleB', others);
    const unknown = await detail('saleB', uuidv7());
    expect(codeOf(outOfScope)).toBe(codeOf(unknown));
    expect(outOfScope.status).toBe(404);
    expect(problemOf(outOfScope.text)).toEqual(problemOf(unknown.text));
    const foreign = await detail('ownerT2', others);
    expect(foreign.status).toBe(404);
    expect(problemOf(foreign.text)).toEqual(problemOf((await detail('ownerT2', uuidv7())).text));
    const denied = await detail('chatOnly', others);
    expect(denied.status).toBe(403);
    expect(denied.text).not.toContain('avatarUrl');
    expect((await request(w, 'chatOnly', 'GET', '/customers')).status).toBe(403);
    for (const reply of [outOfScope, foreign]) expect(reply.text).not.toContain('avatarUrl');
  });
});

describe('avatarUrl on GET /customers (S26-02c)', () => {
  it('signs per customer, null without a copy, and only for customers the role may list', async () => {
    const u = uid();
    const withCopy = await customerWith([{ accountId: accB, uid: u }], 'saleB');
    const without = await customerWith([], 'saleB');
    const items = await listOk('saleB');
    const byId = new Map(items.map((i) => [i.id, i.avatarUrl]));
    expect(byId.get(withCopy)).toMatch(SIGNED);
    expect(byId.get(withCopy)).toContain(urlFor(accB, u));
    expect(byId.get(without)).toBeNull();
    const hidden = await customerWith([{ accountId: accB, uid: uid() }], 'owner');
    expect(byId.has(hidden)).toBe(false);
    expect((await listOk('owner')).find((i) => i.id === hidden)?.avatarUrl).toMatch(SIGNED);
    expect(await listOk('ownerT2')).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ id: hidden })]),
    );
  });

  it('reads every avatar of a page in one statement, whether the page has 1 or 30 customers', async () => {
    await withTenant(w.ta, async (tx) => {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        SELECT gen_random_uuid(), ${w.ta}::uuid, 'manual', 'Bulkavatar ' || g
        FROM generate_series(1, 30) g`);
      await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind,
          channel_account_id, value)
        SELECT gen_random_uuid(), ${w.ta}::uuid, c.id, 'zalo_uid', ${accB}::uuid, 'bulk-' || c.id
        FROM customers c WHERE c.full_name LIKE 'Bulkavatar %'`);
      await tx.execute(sql`INSERT INTO channel_avatars
          (tenant_id, id, channel_account_id, kind, external_id, source_url)
        SELECT ${w.ta}::uuid, gen_random_uuid(), ${accB}::uuid, 'user',
          'bulk-' || c.id, 'https://s120-ava-talk.zadn.vn/a/' || c.id || '.jpg'
        FROM customers c WHERE c.full_name LIKE 'Bulkavatar %'`);
      await tx.execute(sql`UPDATE channel_avatars SET mime_type = 'image/webp', status = 'stored',
        fetched_at = now(),
        storage_key = 'tenants/' || tenant_id || '/avatars/' || channel_account_id || '/user/'
          || external_id || '/' || md5(external_id) || '.webp'
        WHERE external_id LIKE 'bulk-%'`);
    });
    const page = (limit: number) => async () => {
      const items = await listOk('owner', `?q=Bulkavatar&limit=${limit}`);
      expect(items).toHaveLength(limit);
      expect(items.every((i) => i.avatarUrl?.match(SIGNED))).toBe(true);
    };
    const one = await countStatements(/channel_avatars/, page(1));
    const thirty = await countStatements(/channel_avatars/, page(30));
    expect(one).toBe(1);
    expect(thirty).toBe(1);
  });
});

describe('avatarUrl leaks and unconfigured storage (S26-02c)', () => {
  it('has no Zalo URL, key or provider host outside avatarUrl, and every URL is a storage URL', () => {
    expect(bodies.length).toBeGreaterThan(8);
    const origin = new URL(storageConfig.publicEndpoint).origin;
    for (const text of bodies) {
      for (const m of text.matchAll(/"avatarUrl":"([^"]+)"/g))
        expect(m[1]!.startsWith(origin)).toBe(true);
      const rest = text.replace(/"avatarUrl":(?:"[^"]*"|null)/g, '');
      for (const word of FORBIDDEN) expect(rest).not.toContain(word);
    }
  });

  it('answers null everywhere, without throwing, when storage is not configured', async () => {
    const id = await customerWith([{ accountId: accB, uid: uid() }]);
    const app = w.server.app;
    const unconfigured = new CustomerService(
      app.get(CryptoService),
      app.get(AuditWriter),
      app.get(ExportStorage),
      null,
    );
    const actor = { tenantId: w.ta, userId: w.actors.owner.userId };
    const page = await unconfigured.list(actor, undefined, { q: 'Avatar' });
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.every((i) => i.avatarUrl === null)).toBe(true);
    expect((await unconfigured.detail(actor, id)).avatarUrl).toBeNull();
  });
});
