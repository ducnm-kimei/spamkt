// S3-10c (US-CUS-03; permissions.md §5, §7.1 item 2h; CLAUDE.md invariants 1, 2, 3, 8): the tag
// catalogue and custom field definitions over real HTTP. Read with customer.view, write with
// tenant.settings only (no branch scope: another tenant's = missing = 404, same body); limits of
// 100 tags / 30 fields under the advisory lock (two concurrent creates at the edge: one wins);
// names (any case) and keys unique; optimistic version; one audit row per change with its action
// code, and never a tag name, field label or option in audit_logs or the API log.
import {
  customerFieldDefListSchema,
  customerFieldDefSchema,
  customerTagDefListSchema,
  customerTagDefSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { customerFieldDefs, customerTagDefs } from '../../src/db/schema/index.js';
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
const MARKER = `Bi mat ${uuidv7().slice(-8)}`;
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
const suffix = () => uuidv7().slice(-6);
const tagBody = (name = `Nhan ${suffix()}`) => ({ name, color: 'rose' });
const fieldBody = (extra: Record<string, unknown> = {}) => ({
  key: `f_${suffix()}`,
  label: `Truong ${suffix()}`,
  type: 'text',
  ...extra,
});
async function createdTag(key: Key = 'owner', name?: string) {
  const reply = await call(key, 'POST', '/customer-tags', tagBody(name));
  expect(reply.status, reply.text).toBe(201);
  return customerTagDefSchema.parse(json(reply.text));
}
async function createdField(key: Key = 'owner', extra: Record<string, unknown> = {}) {
  const reply = await call(key, 'POST', '/customer-fields', fieldBody(extra));
  expect(reply.status, reply.text).toBe(201);
  return customerFieldDefSchema.parse(json(reply.text));
}
const audits = (action: string, objectId: string) =>
  withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{ actorId: string; after: Record<string, unknown> }>(
      sql`SELECT actor_id AS "actorId", after FROM audit_logs
      WHERE action = ${action} AND object_id = ${objectId} ORDER BY created_at, id`,
    );
    return rows;
  });
const tagCount = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ n: number }>(
      sql`SELECT count(*)::int AS "n" FROM customer_tag_defs`,
    );
    return rows[0]!.n;
  });

beforeAll(async () => {
  w = await buildProfileWorld('customer-defs');
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('/customer-tags', () => {
  it('four cases: owner writes, readers read, 403 without the permission, 404 outside', async () => {
    const tag = await createdTag('owner');
    expect(tag).toMatchObject({ color: 'rose', archived: false });
    const renamed = await call('owner', 'PATCH', `/customer-tags/${tag.id}`, { color: 'sky' });
    expect(renamed.status, renamed.text).toBe(200);
    expect(customerTagDefSchema.parse(json(renamed.text))).toMatchObject({
      id: tag.id,
      name: tag.name,
      color: 'sky',
    });
    for (const key of ['owner', 'mgrB', 'saleB', 'doctor'] as const) {
      const reply = await call(key, 'GET', '/customer-tags');
      expect(reply.status, `${key} ${reply.text}`).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      const ids = customerTagDefListSchema.parse(json(reply.text)).items.map((t) => t.id);
      expect(ids).toContain(tag.id);
    }
    for (const key of ['mgrB', 'saleB'] as const) {
      expect(codeOf(await call(key, 'POST', '/customer-tags', tagBody()))).toBe(
        '403 PERMISSION_DENIED',
      );
      const patch = await call(key, 'PATCH', `/customer-tags/${tag.id}`, { archived: true });
      expect(codeOf(patch)).toBe('403 PERMISSION_DENIED');
    }
    expect(codeOf(await call('chatOnly', 'GET', '/customer-tags'))).toBe('403 PERMISSION_DENIED');
    const foreign = await createdTag('ownerT2');
    const misses = [
      await call('owner', 'PATCH', `/customer-tags/${uuidv7()}`, { archived: true }),
      await call('owner', 'PATCH', '/customer-tags/not-a-uuid', { archived: true }),
      await call('owner', 'PATCH', `/customer-tags/${foreign.id}`, { archived: true }),
      await call('ownerT2', 'PATCH', `/customer-tags/${tag.id}`, { archived: true }),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    const first = problemOf(misses[0]!.text);
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(first);
    const t2 = customerTagDefListSchema.parse(
      json((await call('ownerT2', 'GET', '/customer-tags')).text),
    );
    expect(t2.items.map((t) => t.id)).toEqual([foreign.id]);
    expect((await call('ownerT2', 'GET', `/customer-tags`)).text).not.toContain(tag.name);
  });

  it('names are unique in any case, on create and rename', async () => {
    const name = `VIP ${suffix()}`;
    const vip = await createdTag('owner', name);
    const again = await call('owner', 'POST', '/customer-tags', tagBody(name.toLowerCase()));
    expect(codeOf(again)).toBe('409 TAG_NAME_TAKEN');
    const other = await createdTag('owner');
    const rename = await call('owner', 'PATCH', `/customer-tags/${other.id}`, {
      name: name.toUpperCase(),
    });
    expect(codeOf(rename)).toBe('409 TAG_NAME_TAKEN');
    expect(json((await call('owner', 'PATCH', `/customer-tags/${vip.id}`, { name })).text)).toEqual(
      vip,
    );
  });

  it.each([
    ['an empty body', {}],
    ['an unknown field', { archived: true, id: 'x' }],
    ['a 41 character name', { name: 'x'.repeat(41) }],
    ['an unknown color', { color: 'pink' }],
  ])('PATCH 400 BAD_REQUEST: %s', async (_name, body) => {
    const tag = await createdTag('owner');
    expect(codeOf(await call('owner', 'PATCH', `/customer-tags/${tag.id}`, body))).toBe(
      '400 BAD_REQUEST',
    );
  });

  it('archive then restore: 200 both, one audit row per change with its action', async () => {
    const tag = await createdTag('owner');
    const archived = await call('owner', 'PATCH', `/customer-tags/${tag.id}`, { archived: true });
    expect(customerTagDefSchema.parse(json(archived.text)).archived).toBe(true);
    const same = await call('owner', 'PATCH', `/customer-tags/${tag.id}`, { archived: true });
    expect(same.status).toBe(200);
    const restored = await call('owner', 'PATCH', `/customer-tags/${tag.id}`, { archived: false });
    expect(customerTagDefSchema.parse(json(restored.text)).archived).toBe(false);
    await call('owner', 'PATCH', `/customer-tags/${tag.id}`, { name: `Moi ${suffix()}` });
    const rows = await audits('customer_tag_def.changed', tag.id);
    expect(rows.map((r) => r.after)).toEqual([
      { action: 'created' },
      { action: 'archived' },
      { action: 'restored' },
      { action: 'updated' },
    ]);
    for (const row of rows) expect(row.actorId).toBe(w.actors.owner.userId);
  });
});

describe('/customer-fields', () => {
  it('four cases: owner writes, readers read, 403 without the permission, 404 outside', async () => {
    const field = await createdField('owner', { type: 'select', options: ['Dau', 'Kho'] });
    expect(field).toMatchObject({ type: 'select', options: ['Dau', 'Kho'], version: 1 });
    const patch = await call('owner', 'PATCH', `/customer-fields/${field.id}`, {
      version: 1,
      options: ['Dau', 'Kho', 'Hon hop'],
      sortOrder: 5,
    });
    expect(patch.status, patch.text).toBe(200);
    expect(customerFieldDefSchema.parse(json(patch.text))).toMatchObject({
      options: ['Dau', 'Kho', 'Hon hop'],
      sortOrder: 5,
      version: 2,
    });
    for (const key of ['owner', 'mgrB', 'saleB', 'doctor'] as const) {
      const reply = await call(key, 'GET', '/customer-fields');
      expect(reply.status, `${key} ${reply.text}`).toBe(200);
      const items = customerFieldDefListSchema.parse(json(reply.text)).items;
      expect(items.map((f) => f.id)).toContain(field.id);
    }
    for (const key of ['mgrB', 'saleB'] as const) {
      expect(codeOf(await call(key, 'POST', '/customer-fields', fieldBody()))).toBe(
        '403 PERMISSION_DENIED',
      );
      const body = { version: 2, archived: true };
      expect(codeOf(await call(key, 'PATCH', `/customer-fields/${field.id}`, body))).toBe(
        '403 PERMISSION_DENIED',
      );
    }
    expect(codeOf(await call('chatOnly', 'GET', '/customer-fields'))).toBe('403 PERMISSION_DENIED');
    const foreign = await createdField('ownerT2');
    const body = { version: 1, archived: true };
    const misses = [
      await call('owner', 'PATCH', `/customer-fields/${uuidv7()}`, body),
      await call('owner', 'PATCH', '/customer-fields/x', body),
      await call('owner', 'PATCH', `/customer-fields/${foreign.id}`, body),
      await call('ownerT2', 'PATCH', `/customer-fields/${field.id}`, body),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    const first = problemOf(misses[0]!.text);
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(first);
    const t2 = customerFieldDefListSchema.parse(
      json((await call('ownerT2', 'GET', '/customer-fields')).text),
    );
    expect(t2.items.map((f) => f.id)).toEqual([foreign.id]);
  });

  it('key taken, stale version, immutable key/type, options only for select', async () => {
    const field = await createdField('owner');
    const taken = await call('owner', 'POST', '/customer-fields', fieldBody({ key: field.key }));
    expect(codeOf(taken)).toBe('409 FIELD_KEY_TAKEN');
    const path = `/customer-fields/${field.id}`;
    expect((await call('owner', 'PATCH', path, { version: 1, label: 'Moi' })).status).toBe(200);
    expect(codeOf(await call('owner', 'PATCH', path, { version: 1, label: 'Cu' }))).toBe(
      '409 VERSION_CONFLICT',
    );
    for (const body of [
      { version: 2, key: 'other_key' },
      { version: 2, type: 'number' },
      { version: 2, options: ['a'] },
      { version: 2 },
    ])
      expect(codeOf(await call('owner', 'PATCH', path, body))).toBe('400 BAD_REQUEST');
    for (const body of [
      fieldBody({ options: ['a'] }),
      fieldBody({ type: 'select' }),
      fieldBody({ type: 'select', options: ['a', 'a'] }),
      fieldBody({ key: 'Ab' }),
    ])
      expect(codeOf(await call('owner', 'POST', '/customer-fields', body))).toBe('400 BAD_REQUEST');
    const archived = await call('owner', 'PATCH', path, { version: 2, archived: true });
    expect(customerFieldDefSchema.parse(json(archived.text))).toMatchObject({
      archived: true,
      version: 3,
    });
    const restored = await call('owner', 'PATCH', path, { version: 3, archived: false });
    expect(customerFieldDefSchema.parse(json(restored.text)).archived).toBe(false);
    const rows = await audits('customer_field_def.changed', field.id);
    expect(rows.map((r) => r.after)).toEqual(
      ['created', 'updated', 'archived', 'restored'].map((action) => ({
        action,
        key: field.key,
        type: 'text',
      })),
    );
  });
});

describe('no name, label or option in audit or log', () => {
  it('keeps the marker out of audit_logs (every column) and the API log', async () => {
    const tag = await createdTag('owner', MARKER);
    await call('owner', 'PATCH', `/customer-tags/${tag.id}`, { name: `${MARKER} 2` });
    await call('owner', 'POST', '/customer-tags', tagBody(MARKER));
    const field = await createdField('owner', {
      label: MARKER,
      type: 'select',
      options: [MARKER],
    });
    await call('owner', 'PATCH', `/customer-fields/${field.id}`, {
      version: 1,
      label: `${MARKER} 3`,
      options: [`${MARKER} 4`],
    });
    await call('owner', 'GET', '/customer-tags');
    await call('owner', 'GET', '/customer-fields');
    expect(w.logs.length).toBeGreaterThan(0);
    expect(w.logs.join('\n')).not.toContain(MARKER);
    const rows = await withTenant(w.ta, async (tx) => {
      const { rows: found } = await tx.execute<{ row: string }>(
        sql`SELECT row_to_json(a)::text AS "row" FROM audit_logs a
        UNION ALL SELECT payload::text FROM outbox_events`,
      );
      return found;
    });
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.row).not.toContain(MARKER);
  });
});

describe('limits (last: they fill the tenant)', () => {
  it('100 tags: two concurrent creates at 99, exactly one wins; the 101st is 409', async () => {
    const have = await tagCount(w.ta);
    expect(have).toBeLessThan(99);
    await withTenant(w.ta, (tx) =>
      tx.insert(customerTagDefs).values(
        Array.from({ length: 99 - have }, (_, i) => ({
          id: uuidv7(),
          tenantId: w.ta,
          name: `Day ${i} ${suffix()}`,
          color: 'slate' as const,
        })),
      ),
    );
    const replies = await Promise.all([
      call('owner', 'POST', '/customer-tags', tagBody()),
      call('owner', 'POST', '/customer-tags', tagBody()),
    ]);
    expect(replies.map(codeOf).sort()).toEqual(['201', '409 TAG_LIMIT_REACHED']);
    expect(await tagCount(w.ta)).toBe(100);
    expect(codeOf(await call('owner', 'POST', '/customer-tags', tagBody()))).toBe(
      '409 TAG_LIMIT_REACHED',
    );
    const list = customerTagDefListSchema.parse(
      json((await call('owner', 'GET', '/customer-tags')).text),
    );
    expect(list.items).toHaveLength(100);
  });

  it('30 fields; the 31st is 409', async () => {
    const have = customerFieldDefListSchema.parse(
      json((await call('owner', 'GET', '/customer-fields')).text),
    ).items.length;
    expect(have).toBeLessThan(30);
    await withTenant(w.ta, (tx) =>
      tx.insert(customerFieldDefs).values(
        Array.from({ length: 29 - have }, (_, i) => ({
          id: uuidv7(),
          tenantId: w.ta,
          key: `day_${i}_${suffix()}`,
          label: `Day ${i}`,
          type: 'boolean' as const,
        })),
      ),
    );
    await createdField('owner');
    expect(codeOf(await call('owner', 'POST', '/customer-fields', fieldBody()))).toBe(
      '409 FIELD_LIMIT_REACHED',
    );
  });
});
