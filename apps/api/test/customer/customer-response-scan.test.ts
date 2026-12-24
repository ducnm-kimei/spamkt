// S3-10b (US-CUS-04; CLAUDE.md invariant 7): every route of the customer module (ROUTE_SPECS
// entries under /customers, so a later phase's route joins the scan by itself), called by every
// actor whose customer.phone.full does not cover the customer, never answers with a fixture phone
// in E.164, national or nine-digit form: not in a list, a full-phone search, a profile or a reveal.
// S3-10d: the writes (POST /customers with a new phone, PATCH with a phone in the address) answer
// the masked profile; they are scanned apart (their bodies need the world, and a write must not
// change what the read scan sees). S3-11e: the merge answers the kept profile, masked as well.
// S3-11f: GET /customers/duplicates joins the read scan by itself (no pair yet there); a case
// below records phone duplicates of the fixture phones and scans the pairs for every actor.
// S3-13a: GET /customers/:id/timeline joins the read scan by itself; customer notes holding every
// fixture phone form are seeded on kB and kSale so the timeline has text to leak.
// S3-13b: a tag named with a fixture phone, added then removed on kB and kSale (profile_change
// items naming it), scanned on the timeline for every actor; run last, so the tag never reaches the
// cases above (the tag name on list and profile is the S3-10 contract, not this scan's).
// S3-13c: a message and an internal note holding every fixture phone form on kB's conversations
// (SQL as spa_app), so the conversation day previews and internal notes have text to leak.
import { randomInt } from 'node:crypto';
import {
  customerDetailSchema,
  customerDuplicateListSchema,
  customerTagDefSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { ROUTE_SPECS } from '../support/permission-specs.js';
import {
  buildProfileWorld,
  type Key,
  PHONE_B,
  PHONE_FORMS,
  PHONE_SALE,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
const WRITES = [
  'POST /customers',
  'PATCH /customers/:id',
  'POST /customers/:id/phones',
  'PUT /customers/:id/phones/:identityId',
  'DELETE /customers/:id/phones/:identityId',
  'POST /customers/:id/merge',
  // S3-12d: the body names the caller's branch (the matrix factory needs its world); it answers
  // ids, codes and a masked staff name only. GET /customers/:id/consents joins the read scan.
  'POST /customers/:id/consents',
  // S3-12f: same reason (the caller's branch); it answers an id and an instant only.
  'POST /customers/:id/clinical/notes',
  // S19-03b: order writes answer ids, names and VND totals only; GET /customers/:id/orders joins
  // the read scan.
  'POST /customers/:id/orders',
  'POST /customers/:id/orders/:oid/cancel',
  // S33-03c: a return answers ids, quantities, VND and the handling only.
  'POST /customers/:id/orders/:oid/returns',
  // S13-01b: package writes answer ids, names, session counts and masked texts only.
  'POST /customers/:id/packages',
  'POST /customers/:id/package-sales',
  'PATCH /customers/:id/packages/:pid',
  'POST /customers/:id/packages/:pid/cancel',
  // S13-01c: manual use and reversal answer the package (ids, counts, masked texts) only; both
  // package lists join the read scan.
  'POST /customers/:id/packages/:pid/usages',
  'POST /customers/:id/packages/:pid/usages/:uid/reverse',
  // S33-01b: a conversion and its undo answer the package only.
  'POST /customers/:id/packages/:pid/convert',
  'POST /customers/:id/packages/:pid/conversions/:uid/reverse',
  // S19-04b: payment writes answer ids, names, VND amounts and a masked reason only.
  'POST /customers/:id/payments',
  'POST /customers/:id/payments/:pid/reverse',
  // S33-04a: an adjustment and its void answer ids, VND and a status only, never the reason.
  'POST /customers/:id/balance-adjustments',
  'POST /customers/:id/balance-adjustments/:gid/void',
];
const ALL_ROUTES = Object.entries(ROUTE_SPECS)
  .map(([route, spec]) => ({ verb: route.split(' ')[0]!, path: route.split(' ')[1]!, spec }))
  .filter((r) => r.path === '/customers' || r.path.startsWith('/customers/'));
const ROUTES = ALL_ROUTES.filter((r) => !WRITES.includes(`${r.verb} ${r.path}`));

beforeAll(async () => {
  w = await buildProfileWorld('customer-scan');
  // S3-13a: notes with the fixture phones (no write API yet: SQL as spa_app).
  for (const [customerId, phone] of [
    [w.k.kB, PHONE_B],
    [w.k.kSale, PHONE_SALE],
  ] as const)
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`INSERT INTO customer_notes (id, tenant_id, customer_id, author_user_id, body)
        VALUES (${uuidv7()}::uuid, ${w.ta}::uuid, ${customerId}::uuid,
          ${w.actors.owner.userId}::uuid, ${`Goi ${phone}, 0${phone.slice(3)} hoac ${phone.slice(3)}`})`),
    );
  // S3-13c: a message (the last of its day: the preview) and an internal note on cvB and cvC.
  for (const [conversationId, branchId] of [
    [w.cv.cvB, w.B],
    [w.cv.cvC, w.C],
  ] as const)
    await withTenant(w.ta, async (tx) => {
      const text = PHONE_FORMS.join(' / ');
      await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
          received_at)
        SELECT ${uuidv7()}::uuid, c.tenant_id, now(), c.id, c.channel_account_id, 'inbound',
          'customer', 'webchat', 'text', ${`sdt ${text}`}, ${`z-${uuidv7()}`}, now()
        FROM conversations c WHERE c.id = ${conversationId}::uuid`);
      await tx.execute(sql`INSERT INTO internal_notes (id, tenant_id, conversation_id, branch_id,
          author_user_id, body) VALUES (${uuidv7()}::uuid, ${w.ta}::uuid, ${conversationId}::uuid,
          ${branchId}::uuid, ${w.actors.owner.userId}::uuid, ${`Noi bo ${text}`})`);
    });
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('customer module response scan', () => {
  it('covers the profile and the reveal routes', () => {
    expect(ALL_ROUTES.map((r) => `${r.verb} ${r.path}`)).toEqual(
      expect.arrayContaining([
        ...WRITES, // S3-10d: scanned by the write case below
        'GET /customers',
        'GET /customers/:id',
        'GET /customers/duplicates', // S3-11f
        'GET /customers/:id/timeline', // S3-13a
        'GET /customers/:id/consents', // S3-12d
        'POST /customers/:id/phone/reveal',
        'PUT /customers/:id/tags/:tagId', // S3-10c: 204/404, no body
        'DELETE /customers/:id/tags/:tagId',
      ]),
    );
  });

  it.each(['saleB', 'ktvB', 'doctor', 'viewAll'] as const)(
    'no full phone reaches %s on any route',
    async (key: Key) => {
      const ids = Object.values(w.k);
      const texts: string[] = [];
      let ok = 0;
      for (const { verb, path, spec } of ROUTES) {
        const targets = path.includes(':id') ? ids : [undefined];
        const queries =
          path === '/customers'
            ? [
                '',
                ...[PHONE_B, PHONE_SALE].flatMap((p) => [
                  `?q=${encodeURIComponent(p)}`,
                  `?q=0${p.slice(3)}`,
                ]),
              ]
            : [''];
        for (const id of targets)
          for (const query of queries) {
            const body = spec.body?.({} as never);
            const reply = await request(
              w,
              key,
              verb,
              `${id === undefined ? path : path.replace(':id', id)}${query}`,
              body,
            );
            if (reply.status === 200) ok += 1;
            texts.push(reply.text);
          }
      }
      expect(ok).toBeGreaterThan(1);
      const all = texts.join('\n');
      for (const form of PHONE_FORMS) expect(all).not.toContain(form);
    },
  );

  it('the writes answer no full phone to saleB (no customer.phone.full)', async () => {
    const rest = String(randomInt(100_000, 999_999));
    const e164 = `+84913${rest}`;
    const forms = [e164, `0913${rest}`, `913${rest}`];
    const created = await request(w, 'saleB', 'POST', '/customers', {
      fullName: `Khach 0913${rest}`,
      phone: `0913 ${rest.slice(0, 3)} ${rest.slice(3)}`,
    });
    expect(created.status, created.text).toBe(201);
    const { version } = (
      await withTenant(w.ta, (tx) =>
        tx.execute<{ version: number }>(sql`SELECT version FROM customers WHERE id = ${w.k.kSale}`),
      )
    ).rows[0]!;
    const edited = await request(w, 'saleB', 'PATCH', `/customers/${w.k.kSale}`, {
      version,
      address: `Goi ${forms[1]} hoac ${e164}`,
    });
    expect(edited.status, edited.text).toBe(200);
    for (const reply of [created, edited]) {
      customerDetailSchema.parse(JSON.parse(reply.text));
      for (const form of [...forms, ...PHONE_FORMS]) expect(reply.text).not.toContain(form);
    }
  });
});

it('phone add, change and remove never expose a full phone to saleB', async () => {
  const path = `/customers/${w.k.kSale}/phones`;
  const first = `091${randomInt(1000000, 10000000)}`;
  const second = `092${randomInt(1000000, 10000000)}`;
  const added = await request(w, 'saleB', 'POST', path, { phone: first });
  expect(added.status, added.text).toBe(201);
  customerDetailSchema.parse(JSON.parse(added.text));
  const identity = (
    await withTenant(w.ta, (tx) =>
      tx.execute<{ id: string }>(
        sql`SELECT id FROM customer_identities WHERE customer_id = ${w.k.kSale} AND kind = 'phone' AND value = ${`+84${first.slice(1)}`}`,
      ),
    )
  ).rows[0]!;
  const changed = await request(w, 'saleB', 'PUT', `${path}/${identity.id}`, { phone: second });
  expect(changed.status, changed.text).toBe(200);
  customerDetailSchema.parse(JSON.parse(changed.text));
  const next = (
    await withTenant(w.ta, (tx) =>
      tx.execute<{ id: string }>(
        sql`SELECT id FROM customer_identities WHERE customer_id = ${w.k.kSale} AND kind = 'phone' AND value = ${`+84${second.slice(1)}`}`,
      ),
    )
  ).rows[0]!;
  const removed = await request(w, 'saleB', 'DELETE', `${path}/${next.id}`);
  expect(removed.status, removed.text).toBe(204);
  for (const reply of [added, changed, removed])
    for (const form of [
      ...PHONE_FORMS,
      first,
      second,
      `+84${first.slice(1)}`,
      `+84${second.slice(1)}`,
      first.slice(1),
      second.slice(1),
    ])
      expect(reply.text).not.toContain(form);
});

it('merge answers the kept profile without a full phone to saleB (S3-11e)', async () => {
  const make = async () => {
    const reply = await request(w, 'saleB', 'POST', '/customers', {
      fullName: 'Khach gop',
    });
    expect(reply.status, reply.text).toBe(201);
    return customerDetailSchema.parse(JSON.parse(reply.text)).id;
  };
  const [k, m] = [await make(), await make()];
  const value = `091${randomInt(1000000, 10000000)}`;
  const held = await request(w, 'saleB', 'POST', `/customers/${k}/phones`, { phone: value });
  expect(held.status, held.text).toBe(201);
  const taken = await request(w, 'saleB', 'POST', `/customers/${m}/phones`, { phone: value });
  expect(taken.status, taken.text).toBe(409);
  const merged = await request(w, 'saleB', 'POST', `/customers/${k}/merge`, {
    mergedCustomerId: m,
    keptVersion: 1,
    mergedVersion: 1,
  });
  expect(merged.status, merged.text).toBe(200);
  expect(customerDetailSchema.parse(JSON.parse(merged.text)).id).toBe(k);
  for (const form of [...PHONE_FORMS, value, `+84${value.slice(1)}`, value.slice(1)])
    expect(merged.text).not.toContain(form);
});

it('duplicate pairs never carry a full phone or a blind index (S3-11f)', async () => {
  // kC (C) claims kB's phone, kB claims kSale's: both pairs are owner's and viewAll's to see.
  for (const [claimer, phone] of [
    [w.k.kC, PHONE_B],
    [w.k.kB, PHONE_SALE],
  ] as const) {
    const reply = await request(w, 'owner', 'POST', `/customers/${claimer}/phones`, {
      phone: `0${phone.slice(3)}`,
    });
    expect(reply.status, reply.text).toBe(409);
  }
  for (const key of ['owner', 'saleB', 'ktvB', 'doctor', 'viewAll', 'viewPhoneB'] as const) {
    for (const query of ['', `?customerId=${w.k.kB}`]) {
      const reply = await request(w, key, 'GET', `/customers/duplicates${query}`);
      expect([200, 403], reply.text).toContain(reply.status);
      if (reply.status === 200) {
        const { items } = customerDuplicateListSchema.parse(JSON.parse(reply.text));
        if (key === 'owner' || key === 'viewAll') expect(items).toHaveLength(2);
      }
      expect(reply.text).not.toMatch(/bidx/i);
      // owner holds customer.phone.full over all: kSale's phone-like name is shown, phones never.
      const forms = key === 'owner' ? [PHONE_B, PHONE_SALE] : PHONE_FORMS;
      for (const form of forms) expect(reply.text, key).not.toContain(form);
    }
  }
});

it('timeline conversation days and internal notes never carry a full phone (S3-13c)', async () => {
  let chat = 0;
  for (const key of ['owner', 'mgrB', 'ktvB', 'doctor', 'viewPhoneB'] as const) {
    const reply = await request(
      w,
      key,
      'GET',
      `/customers/${w.k.kB}/timeline?kinds=conversation_day,internal_note`,
    );
    expect([200, 403, 404], reply.text).toContain(reply.status);
    if (reply.text.includes('"conversation_day"')) chat += 1;
    for (const form of PHONE_FORMS) expect(reply.text, key).not.toContain(form);
  }
  // Not vacuous: owner, mgrB, ktvB and doctor see kB's chat items.
  expect(chat).toBeGreaterThanOrEqual(4);
});

it('timeline profile changes never carry a full phone of a tag name (S3-13b)', async () => {
  const created = await request(w, 'owner', 'POST', '/customer-tags', {
    name: `VIP 0${PHONE_B.slice(3)}`,
    color: 'rose',
  });
  expect(created.status, created.text).toBe(201);
  const tagId = customerTagDefSchema.parse(JSON.parse(created.text)).id;
  for (const id of [w.k.kB, w.k.kSale])
    for (const verb of ['PUT', 'DELETE']) {
      const reply = await request(w, 'owner', verb, `/customers/${id}/tags/${tagId}`);
      expect(reply.status, reply.text).toBe(204);
    }
  let named = 0;
  for (const key of ['owner', 'saleB', 'ktvB', 'doctor', 'viewAll', 'viewPhoneB'] as const)
    for (const id of Object.values(w.k)) {
      const reply = await request(w, key, 'GET', `/customers/${id}/timeline?kinds=profile_change`);
      expect([200, 403, 404], reply.text).toContain(reply.status);
      if (reply.text.includes(tagId)) named += 1;
      for (const form of PHONE_FORMS) expect(reply.text, key).not.toContain(form);
    }
  expect(named).toBeGreaterThan(1);
});
