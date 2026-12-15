// S3-10c (US-CUS-03; permissions.md §5; CLAUDE.md invariants 1, 2, 8): attaching and detaching a
// tag over real HTTP. customer.edit within the customer scope (403 without it, the same 404 body
// outside it, for another tenant's customer or tag, a malformed id or a merged customer);
// idempotent (one row, one customer.tag_added audit); detaching an unattached tag is 204 without
// audit; an archived tag cannot be attached (409) but can be detached; customers.version is not
// bumped; the customer list filter sees the tag at once.
import { customerListSchema, customerTagDefSchema } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  problemOf,
  type ProfileWorld,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
const call = (key: Key, method: string, path: string, body?: unknown) =>
  send(
    w.server.port,
    method,
    `${key === 'ownerT2' ? w.foreignHost : w.host}:${w.server.port}`,
    path,
    {
      lines: [['authorization', `Bearer ${w.actors[key].token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
const put = (key: Key, customerId: string, tagId: string) =>
  call(key, 'PUT', `/customers/${customerId}/tags/${tagId}`);
const del = (key: Key, customerId: string, tagId: string) =>
  call(key, 'DELETE', `/customers/${customerId}/tags/${tagId}`);
async function newTag(key: Key = 'owner') {
  const reply = await call(key, 'POST', '/customer-tags', {
    name: `Gan ${uuidv7().slice(-8)}`,
    color: 'teal',
  });
  expect(reply.status, reply.text).toBe(201);
  return customerTagDefSchema.parse(json(reply.text)).id;
}
const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  withTenant(w.ta, async (tx) => (await tx.execute<T>(query)).rows);
const attached = async (customerId: string, tagId: string) =>
  (
    await inTenant<{ n: number }>(sql`SELECT count(*)::int AS "n" FROM customer_tags
      WHERE customer_id = ${customerId} AND tag_id = ${tagId}`)
  )[0]!.n;
const audits = (action: string, customerId: string, tagId: string) =>
  inTenant<{ actorId: string }>(sql`SELECT actor_id AS "actorId" FROM audit_logs
    WHERE action = ${action} AND object_id = ${customerId} AND after->>'tagId' = ${tagId}`);
async function versionOf(customerId: string) {
  const rows = await inTenant<{ v: number }>(
    sql`SELECT version AS "v" FROM customers WHERE id = ${customerId}`,
  );
  return rows[0]!.v;
}

beforeAll(async () => {
  w = await buildProfileWorld('customer-tags');
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('PUT/DELETE /customers/:id/tags/:tagId', () => {
  it('four cases: 204 in the edit scope, 403 without customer.edit, 404 outside', async () => {
    const tag = await newTag();
    for (const reply of [await put('mgrB', w.k.kB, tag), await del('mgrB', w.k.kB, tag)]) {
      expect(reply.status, reply.text).toBe(204);
      expect(reply.text).toBe('');
      expect(reply.headers['cache-control']).toBe('no-store');
    }
    expect((await put('saleB', w.k.kSale, tag)).status).toBe(204);
    expect((await del('saleB', w.k.kSale, tag)).status).toBe(204);
    for (const key of ['doctor', 'ktvB'] as const) {
      expect(codeOf(await put(key, w.k.kB, tag))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await del(key, w.k.kB, tag))).toBe('403 PERMISSION_DENIED');
    }
    const foreignTag = await newTag('ownerT2');
    // S15-06a: mgrB holds customer.edit at all (ADR 0003 M6); editB stays branch-scoped.
    expect((await put('mgrB', w.k.kC, tag)).status).toBe(204);
    expect((await del('mgrB', w.k.kC, tag)).status).toBe(204);
    const misses = [
      await put('editB', w.k.kC, tag),
      await del('editB', w.k.kC, tag),
      await put('saleB', w.k.kC, tag),
      await put('saleB', w.k.kB, tag),
      await put('owner', w.k.kForeign, tag),
      await put('owner', w.k.kB, foreignTag),
      await del('owner', w.k.kB, foreignTag),
      await put('ownerT2', w.k.kB, tag),
      await put('owner', w.k.kB, uuidv7()),
      await put('owner', 'not-a-uuid', tag),
      await put('owner', w.k.kB, 'not-a-uuid'),
      await put('owner', w.k.kMerged, tag),
      await del('owner', w.k.kMerged, tag),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    const first = problemOf(misses[0]!.text);
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(first);
    expect(await attached(w.k.kC, tag)).toBe(0);
    expect(await attached(w.k.kMerged, tag)).toBe(0);
  });

  it('idempotent: one row and one audit; detaching an unattached tag writes nothing', async () => {
    const tag = await newTag();
    const version = await versionOf(w.k.kB);
    expect((await put('mgrB', w.k.kB, tag)).status).toBe(204);
    expect((await put('mgrB', w.k.kB, tag)).status).toBe(204);
    expect(await attached(w.k.kB, tag)).toBe(1);
    const added = await audits('customer.tag_added', w.k.kB, tag);
    expect(added).toEqual([{ actorId: w.actors.mgrB.userId }]);
    const listed = customerListSchema.parse(
      json((await call('mgrB', 'GET', `/customers?tagId=${tag}`)).text),
    );
    expect(listed.items.map((c) => c.id)).toEqual([w.k.kB]);
    expect((await del('mgrB', w.k.kB, tag)).status).toBe(204);
    expect((await del('mgrB', w.k.kB, tag)).status).toBe(204);
    expect(await attached(w.k.kB, tag)).toBe(0);
    expect(await audits('customer.tag_removed', w.k.kB, tag)).toHaveLength(1);
    const other = await newTag();
    expect((await del('owner', w.k.kC, other)).status).toBe(204);
    expect(await audits('customer.tag_removed', w.k.kC, other)).toHaveLength(0);
    expect(await versionOf(w.k.kB)).toBe(version);
    const empty = customerListSchema.parse(
      json((await call('mgrB', 'GET', `/customers?tagId=${tag}`)).text),
    );
    expect(empty.items).toEqual([]);
  });

  it('an archived tag: attach 409 TAG_ARCHIVED, detach still 204', async () => {
    const tag = await newTag();
    expect((await put('owner', w.k.kC, tag)).status).toBe(204);
    const archive = await call('owner', 'PATCH', `/customer-tags/${tag}`, { archived: true });
    expect(archive.status).toBe(200);
    expect(codeOf(await put('owner', w.k.kB, tag))).toBe('409 TAG_ARCHIVED');
    expect(await attached(w.k.kB, tag)).toBe(0);
    expect(await audits('customer.tag_added', w.k.kB, tag)).toHaveLength(0);
    expect((await put('owner', w.k.kC, tag)).status).toBe(409);
    expect((await del('owner', w.k.kC, tag)).status).toBe(204);
    expect(await attached(w.k.kC, tag)).toBe(0);
    expect(await audits('customer.tag_removed', w.k.kC, tag)).toHaveLength(1);
  });
  it('an attach racing an archive waits for it and gets 409 (no archived tag on a customer)', async () => {
    const tag = await newTag();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const held = new Promise<void>((resolve) => (locked = resolve));
    const archiving = withTenant(w.ta, async (tx) => {
      await tx.execute(
        sql`UPDATE customer_tag_defs SET archived_at = now() WHERE id = ${tag}::uuid`,
      );
      locked();
      await gate;
    });
    await held;
    const racing = put('owner', w.k.kB, tag);
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await archiving;
    expect(codeOf(await racing)).toBe('409 TAG_ARCHIVED');
    expect(await attached(w.k.kB, tag)).toBe(0);
  });

  it('two PATCHes: the second waits for the first and keeps its archived state', async () => {
    const tag = await newTag();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const held = new Promise<void>((resolve) => (locked = resolve));
    const archiving = withTenant(w.ta, async (tx) => {
      await tx.execute(
        sql`UPDATE customer_tag_defs SET archived_at = now() WHERE id = ${tag}::uuid`,
      );
      locked();
      await gate;
    });
    await held;
    const racing = call('owner', 'PATCH', `/customer-tags/${tag}`, { color: 'sky' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await archiving;
    const reply = await racing;
    expect(reply.status, reply.text).toBe(200);
    expect(customerTagDefSchema.parse(json(reply.text))).toMatchObject({
      color: 'sky',
      archived: true,
    });
  });
});
