// S18-07a; CLAUDE.md invariants 1, 2, 7: POST /customers/lookup resolves up to 200 customer ids
// in request order for the segment editor, over real HTTP, spa_app under RLS, permissions reloaded
// per call. Unknown, merged, out-of-scope and other-tenant ids are silently omitted; phones are
// always masked and phone-like names are masked too. No Zalo or other external service is called.
import { customerLookupSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
/** Every name written by this fixture: never in the API log. */
const secrets = ['Nguyễn Thị Hồng', 'Khach C', '0987654321', 'Merged', 'Merged 2', 'Foreign'];

async function lookup(key: Key, ids: unknown) {
  const reply = await request(w, key, 'POST', '/customers/lookup', { ids });
  expect(reply.status, reply.text).toBe(200);
  return reply;
}

beforeAll(async () => {
  w = await buildProfileWorld('customer-lookup');
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('POST /customers/lookup', () => {
  it('owner gets names and masked phones in request order, no-store', async () => {
    const reply = await request(w, 'owner', 'POST', '/customers/lookup', {
      ids: [w.k.kC, w.k.kB, w.k.kSale],
    });
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const body = customerLookupSchema.parse(json(reply.text));
    expect(body.items.map((i) => i.id)).toEqual([w.k.kC, w.k.kB, w.k.kSale]);
    const kB = body.items.find((i) => i.id === w.k.kB)!;
    expect(kB.name).toBe('Nguyễn Thị Hồng');
    expect(kB.phone).toBe('09xx xxx 678');
  });

  it('masks a phone-like display name and never returns a full phone', async () => {
    const reply = await lookup('owner', [w.k.kSale]);
    expect(reply.text).not.toMatch(/\b0\d{9}\b|\+84\d{9}/);
    const [item] = customerLookupSchema.parse(json(reply.text)).items;
    expect(item?.id).toBe(w.k.kSale);
    expect(item?.name).not.toContain('0987654321');
    expect(item?.name).toBe('09xx xxx 321');
  });

  it('403 PERMISSION_DENIED without customer.view, also with an invalid body', async () => {
    for (const key of ['chatOnly', 'phoneOnly'] as const) {
      expect(codeOf(await request(w, key, 'POST', '/customers/lookup', { ids: [w.k.kB] }))).toBe(
        '403 PERMISSION_DENIED',
      );
      expect(
        codeOf(await request(w, key, 'POST', '/customers/lookup', { ids: ['not-a-uuid'] })),
      ).toBe('403 PERMISSION_DENIED');
    }
  });

  it('editB (customer.view branch) sees only the branch-B customer', async () => {
    const reply = await lookup('editB', [w.k.kB, w.k.kC]);
    expect(customerLookupSchema.parse(json(reply.text)).items.map((i) => i.id)).toEqual([w.k.kB]);
  });

  it('saleB sees only the customer assigned to them', async () => {
    const reply = await lookup('saleB', [w.k.kSale, w.k.kB]);
    expect(customerLookupSchema.parse(json(reply.text)).items.map((i) => i.id)).toEqual([
      w.k.kSale,
    ]);
  });

  it("omits another tenant's ids on both sides", async () => {
    expect(customerLookupSchema.parse(json((await lookup('ownerT2', [w.k.kB])).text))).toEqual({
      items: [],
    });
    expect(customerLookupSchema.parse(json((await lookup('owner', [w.k.kForeign])).text))).toEqual({
      items: [],
    });
  });

  it('omits merged and unknown ids without error', async () => {
    const reply = await lookup('owner', [w.k.kMerged, w.k.kMerged2, w.k.kB, uuidv7()]);
    expect(customerLookupSchema.parse(json(reply.text)).items.map((i) => i.id)).toEqual([w.k.kB]);
  });

  it('accepts 200 ids and rejects malformed bodies with 400 BAD_REQUEST', async () => {
    const random = Array.from({ length: 199 }, () => uuidv7());
    const max = await lookup('owner', [w.k.kB, ...random]);
    expect(customerLookupSchema.parse(json(max.text)).items.map((i) => i.id)).toEqual([w.k.kB]);

    const bad = [
      { ids: Array.from({ length: 201 }, () => uuidv7()) },
      { ids: [] },
      { ids: [w.k.kB, w.k.kB] },
      { ids: [w.k.kB, w.k.kB.toUpperCase()] },
      { ids: ['x'] },
      { ids: [w.k.kB], extra: 1 },
    ];
    for (const body of bad) {
      expect(
        codeOf(await request(w, 'owner', 'POST', '/customers/lookup', body)),
        JSON.stringify(body).slice(0, 80),
      ).toBe('400 BAD_REQUEST');
    }
    const noBody = await send(
      w.server.port,
      'POST',
      `${w.host}:${w.server.port}`,
      '/customers/lookup',
      { lines: [['authorization', `Bearer ${w.actors.owner.token}`]] },
    );
    expect(codeOf(noBody)).toBe('400 BAD_REQUEST');
  });

  it('labels rows with the customer code, inside customer.view only (S35-01)', async () => {
    const { kB, kC, kSale } = w.k;
    const run = (query: ReturnType<typeof sql>) => withTenant(w.ta, (tx) => tx.execute(query));
    const names = async (key: Key, ids: string[]) =>
      customerLookupSchema
        .parse(json((await lookup(key, ids)).text))
        .items.map((i) => [i.id, i.name]);
    await run(sql`UPDATE customers SET customer_code = CASE id WHEN ${kB}::uuid THEN 'KH-HONG'
      WHEN ${kC}::uuid THEN 'KH-TRONG' ELSE 'KH-SO' END WHERE id IN (${kB}, ${kC}, ${kSale})`);
    await run(sql`UPDATE customers SET full_name = NULL WHERE id = ${kC}`);
    try {
      expect(await names('owner', [kB, kC])).toEqual([
        [kB, 'KH-HONG - Nguyễn Thị Hồng'],
        [kC, 'KH-TRONG'],
      ]);
      expect(await names('owner', [kSale])).toEqual([[kSale, 'KH-SO - 09xx xxx 321']]);

      const denied = await request(w, 'chatOnly', 'POST', '/customers/lookup', { ids: [kB] });
      expect(codeOf(denied)).toBe('403 PERMISSION_DENIED');
      expect(denied.text).not.toContain('KH-HONG');
      const scoped = await lookup('saleB', [kSale, kB]);
      expect(scoped.text).not.toContain(kB);
      expect(scoped.text).not.toContain('KH-HONG');
      const foreign = await lookup('ownerT2', [kB, kC, kSale]);
      expect(foreign.text).not.toContain('KH-');

      await run(sql`DELETE FROM customer_assignees
        WHERE customer_id = ${kSale} AND user_id = ${w.actors.saleB.userId}`);
      try {
        const revoked = await lookup('saleB', [kSale]);
        expect(revoked.text).not.toContain('KH-SO');
        expect(customerLookupSchema.parse(json(revoked.text)).items).toEqual([]);
      } finally {
        await run(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
          VALUES (${w.ta}, ${kSale}, ${w.actors.saleB.userId}, 'sale')`);
      }
    } finally {
      await run(sql`UPDATE customers SET full_name = 'Khach C' WHERE id = ${kC}`);
      await run(
        sql`UPDATE customers SET customer_code = NULL WHERE id IN (${kB}, ${kC}, ${kSale})`,
      );
    }
  });

  it('is its own route: never read as POST /customers/:id', async () => {
    const reply = await lookup('owner', [w.k.kB]);
    expect(Object.keys(json(reply.text))).toEqual(['items']);
  });
});

it('logs no customer name', () => {
  expect(w.logs.length).toBeGreaterThan(0);
  const text = w.logs.join('\n');
  for (const secret of secrets) expect(text).not.toContain(secret);
});
