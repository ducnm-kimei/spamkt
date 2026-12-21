import {
  portalPublicProductListSchema,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { withTenant } from '../../src/platform/db/index.js';
import type { Reply } from '../support/http.js';
import { portalWorld } from './portal.fixture.js';

let f: Awaited<ReturnType<typeof portalWorld>>;
const retail = uuid();
const consumable = uuid();
const archived = uuid();
const foreign = uuid();
const path = (id: string) => `/portal-settings/products/${id}`;
const publishBody = { version: 0, published: true, sortOrder: 0 };

const view = (r: Reply) => {
  expect(r.status, r.text).toBe(200);
  return portalSettingsViewSchema.parse(JSON.parse(r.text));
};
const problem = (r: Reply, status: number, code: string) => {
  expect(r.status, r.text).toBe(status);
  expect(JSON.parse(r.text)).toMatchObject({ code });
};
const publicList = async () => {
  const reply = await f.call('owner', 'GET', '/portal/public/products', undefined, {
    authorization: '',
  });
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return portalPublicProductListSchema.parse(JSON.parse(reply.text)).products;
};
const seed = (
  tenant: string,
  creator: string,
  id: string,
  name: string,
  kind: 'retail' | 'consumable',
) =>
  withTenant(tenant, (tx) =>
    tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, sale_price_vnd, created_by)
      VALUES (${id}::uuid, ${tenant}::uuid, ${id.slice(-12)}, ${name}, ${kind}, 'chai',
        ${kind === 'retail' ? 250000 : null}, ${creator}::uuid)`),
  );

beforeAll(async () => {
  f = await portalWorld();
  const settings = portalSettingsViewSchema.parse(JSON.parse((await f.call('owner', 'GET')).text));
  view(
    await f.call('owner', 'PUT', '/portal-settings', {
      ...portalSettingsBodySchema.strip().parse(settings.settings),
      enabled: true,
    }),
  );
  const owner = f.actors.owner.userId;
  await seed(f.ta, owner, retail, 'Serum 0901 234 567', 'retail');
  await seed(f.ta, owner, consumable, 'Cotton pads', 'consumable');
  await seed(f.ta, owner, archived, 'Old cream', 'retail');
  await withTenant(f.ta, (tx) =>
    tx.execute(
      sql`UPDATE products SET status = 'archived', archived_at = now() WHERE id = ${archived}::uuid`,
    ),
  );
  await seed(f.tb, f.actors.ownerB.userId, foreign, 'Foreign serum', 'retail');
});

afterAll(async () => {
  await f?.close();
});

it('checks permission and all scope before the body', async () => {
  expect((await f.call('owner', 'PUT', path(retail), {}, { authorization: '' })).status).toBe(401);
  problem(await f.call('sale', 'PUT', path(retail), {}), 403, 'PERMISSION_DENIED');
  problem(await f.call('mgrA', 'PUT', path(retail), {}), 403, 'PERMISSION_DENIED');
});

it('hides consumable, archived, foreign, unknown and malformed ids behind the same 404', async () => {
  for (const target of [uuid(), consumable, archived, foreign, 'malformed'])
    problem(await f.call('owner', 'PUT', path(target), publishBody), 404, 'NOT_FOUND');
});

it('shows a product to guests only after publishing, masked and without price by default', async () => {
  expect(view(await f.call('owner', 'GET')).products.map((p) => p.productId)).toEqual([retail]);
  expect(await publicList()).toEqual([]);
  view(
    await f.call('owner', 'PUT', path(retail), {
      ...publishBody,
      publicDescription: 'Call 0901 234 567',
    }),
  );
  const [product] = await publicList();
  expect(product).toMatchObject({ id: retail, unit: 'chai', category: null });
  expect(product).not.toHaveProperty('referencePriceVnd');
  expect(JSON.stringify(product)).not.toContain('0901 234 567');
  const other = await f.call('ownerB', 'GET', '/portal/public/products', undefined, {
    authorization: '',
  });
  expect(other.text).not.toContain(retail);
});

it('shows a branch-scoped manager only the published products and audits the save', async () => {
  const hidden = uuid();
  await seed(f.ta, f.actors.owner.userId, hidden, 'Not published yet', 'retail');
  expect(view(await f.call('mgrA', 'GET')).products.map((p) => p.productId)).toEqual([retail]);
  expect(view(await f.call('owner', 'GET')).products).toHaveLength(2);
  const { rows } = await withTenant(f.ta, (tx) =>
    tx.execute(
      sql`SELECT after FROM audit_logs WHERE action = 'portal.settings_changed' AND after->>'target' = 'product'`,
    ),
  );
  expect(rows).toContainEqual({
    after: { target: 'product', targetId: retail, fields: ['public_description', 'published'] },
  });
});

it('refuses delete, re-pointing and cross-tenant rows at the database', async () => {
  const owner = f.actors.owner.userId;
  for (const statement of [
    sql`DELETE FROM portal_products`,
    sql`UPDATE portal_products SET product_id = ${consumable}::uuid`,
    sql`INSERT INTO portal_products (tenant_id, product_id, updated_by)
      VALUES (${f.tb}::uuid, ${foreign}::uuid, ${f.actors.ownerB.userId}::uuid)`,
    sql`INSERT INTO portal_products (tenant_id, product_id, updated_by)
      VALUES (${f.ta}::uuid, ${foreign}::uuid, ${owner}::uuid)`,
  ])
    await expect(withTenant(f.ta, (tx) => tx.execute(statement))).rejects.toThrow();
});

it('rejects a stale version and hides the product again after unpublishing', async () => {
  problem(await f.call('owner', 'PUT', path(retail), publishBody), 409, 'VERSION_CONFLICT');
  view(
    await f.call('owner', 'PUT', path(retail), { ...publishBody, version: 1, published: false }),
  );
  expect(await publicList()).toEqual([]);
});
