// S3-10b (US-CUS-04; permissions.md §2, §5; CLAUDE.md invariants 2, 7, 8): the full phone
// numbers of one customer over real HTTP. Four permission cases (customer.phone.full AND
// customer.view, the intersection of both scopes), the same 404 body for every miss (another
// tenant's, merged, out of either scope), one customer.phone_viewed audit row per call that
// returns a number (none on 403/404 or without a number; an audit failure returns nothing),
// no-store, and the number never in audit_logs, an outbox payload or the API log.
import { customerPhoneRevealSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  PHONE_B,
  PHONE_FORMS,
  PHONE_SALE,
  problemOf,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
const pathOf = (id: string) => `/customers/${id}/phone/reveal`;
const reveal = (key: Key, id: string, body: unknown = {}) =>
  request(w, key, 'POST', pathOf(id), body);
const audits = (customerId: string) =>
  withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{
      actorId: string;
      objectType: string;
      before: unknown;
      after: unknown;
    }>(sql`SELECT actor_id AS "actorId", object_type AS "objectType", before, after
      FROM audit_logs WHERE action = 'customer.phone_viewed' AND object_id = ${customerId}
      ORDER BY created_at, id`);
    return rows;
  });
const noPhone = (text: string) => {
  for (const form of PHONE_FORMS) expect(text).not.toContain(form);
};

beforeAll(async () => {
  w = await buildProfileWorld('customer-reveal');
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('POST /customers/:id/phone/reveal', () => {
  it('four cases: 200 in both scopes, 403 without either permission, 404 outside', async () => {
    for (const key of ['owner', 'mgrB'] as const) {
      const reply = await reveal(key, w.k.kB);
      expect(reply.status, reply.text).toBe(200);
      const body = customerPhoneRevealSchema.parse(json(reply.text));
      expect(body).toEqual({
        customerId: w.k.kB,
        phones: [{ identityId: w.phoneIdentityB, value: PHONE_B }],
      });
    }
    for (const key of ['saleB', 'ktvB', 'phoneOnly'] as const) {
      const reply = await reveal(key, key === 'saleB' ? w.k.kSale : w.k.kB);
      expect(codeOf(reply)).toBe('403 PERMISSION_DENIED');
      noPhone(reply.text);
    }
    const misses = [
      await reveal('viewPhoneB', w.k.kSale),
      await reveal('viewPhoneB', w.k.kC),
      await reveal('owner', w.k.kForeign),
      await reveal('ownerT2', w.k.kB),
      await reveal('owner', w.k.kMerged),
      await reveal('owner', 'not-a-uuid'),
    ];
    for (const reply of misses) {
      expect(codeOf(reply)).toBe('404 NOT_FOUND');
      noPhone(reply.text);
    }
    const first = problemOf(misses[0]!.text);
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(first);
    // The intersection: viewPhoneB sees kSale (customer.view all) but its phone scope is B only.
    expect((await request(w, 'viewPhoneB', 'GET', `/customers/${w.k.kSale}`)).status).toBe(200);
    expect((await reveal('viewPhoneB', w.k.kB)).status).toBe(200);
  });

  it('S15-06a: mgrB (customer.phone.full at all) reveals a customer of branch C, audited', async () => {
    const before = (await audits(w.k.kSale)).length;
    const reply = await reveal('mgrB', w.k.kSale);
    expect(reply.status, reply.text).toBe(200);
    const body = customerPhoneRevealSchema.parse(json(reply.text));
    expect(body.customerId).toBe(w.k.kSale);
    expect(body.phones.map((p) => p.value)).toEqual([PHONE_SALE]);
    const rows = await audits(w.k.kSale);
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({ actorId: w.actors.mgrB.userId, objectType: 'customer' });
    // kC has no phone: 200 with no number and no audit row.
    const empty = await reveal('mgrB', w.k.kC);
    expect(empty.status).toBe(200);
    expect(customerPhoneRevealSchema.parse(json(empty.text)).phones).toEqual([]);
    expect(await audits(w.k.kC)).toHaveLength(0);
  });

  it('one audit row per call that returns a number; none on 403/404 or without a number', async () => {
    const before = (await audits(w.k.kB)).length;
    expect((await reveal('owner', w.k.kB)).status).toBe(200);
    expect((await reveal('owner', w.k.kB)).status).toBe(200);
    const rows = await audits(w.k.kB);
    expect(rows).toHaveLength(before + 2);
    for (const row of rows.slice(before)) {
      expect(row).toMatchObject({ actorId: w.actors.owner.userId, objectType: 'customer' });
      expect([null, {}]).toContainEqual(row.before);
      expect([null, {}]).toContainEqual(row.after);
    }
    const after = rows.length;
    await reveal('ktvB', w.k.kB);
    await reveal('mgrB', w.k.kC);
    expect(await audits(w.k.kB)).toHaveLength(after);
    expect(await audits(w.k.kC)).toHaveLength(0);
    const empty = await reveal('owner', w.k.kC);
    expect(empty.status).toBe(200);
    expect(customerPhoneRevealSchema.parse(json(empty.text))).toEqual({
      customerId: w.k.kC,
      phones: [],
    });
    expect(await audits(w.k.kC)).toHaveLength(0);
  });

  it('an audit failure rolls back and returns no number', async () => {
    const before = (await audits(w.k.kB)).length;
    const original = AuditWriter.prototype.record;
    const spy = vi.spyOn(AuditWriter.prototype, 'record').mockImplementation(function (
      this: AuditWriter,
      ...args: Parameters<AuditWriter['record']>
    ) {
      if (args[1].action === 'customer.phone_viewed') throw new Error('AUDIT_DOWN');
      return original.apply(this, args);
    });
    try {
      const reply = await reveal('owner', w.k.kB);
      expect(reply.status).toBe(500);
      noPhone(reply.text);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(await audits(w.k.kB)).toHaveLength(before);
  });

  it('no-store on 200, 403 and 404; an unknown body field is 400; no GET route', async () => {
    const replies = [
      await reveal('owner', w.k.kB),
      await reveal('saleB', w.k.kSale),
      await reveal('viewPhoneB', w.k.kC),
    ];
    expect(replies.map((r) => r.status)).toEqual([200, 403, 404]);
    for (const reply of replies) expect(reply.headers['cache-control']).toBe('no-store');
    expect(codeOf(await reveal('owner', w.k.kB, { x: 1 }))).toBe('400 BAD_REQUEST');
    const getReply = await request(w, 'owner', 'GET', pathOf(w.k.kB));
    expect([404, 405]).toContain(getReply.status);
    noPhone(getReply.text);
  });

  it('the number is never in audit_logs, an outbox payload or the API log', async () => {
    expect((await reveal('owner', w.k.kB)).status).toBe(200);
    const stored = await withTenant(w.ta, async (tx) => {
      const audit = await tx.execute<{ row: string }>(sql`SELECT concat_ws(' ', a.action,
          a.object_type, a.object_id::text, a.before::text, a.after::text, a.ip::text,
          a.device) AS row FROM audit_logs a`);
      const outbox = await tx.execute<{ row: string }>(
        sql`SELECT payload::text AS row FROM outbox_events`,
      );
      return [...audit.rows, ...outbox.rows].map((r) => r.row).join('\n');
    });
    expect(stored).toContain('customer.phone_viewed');
    noPhone(stored);
    noPhone(w.logs.join('\n'));
  });
});
