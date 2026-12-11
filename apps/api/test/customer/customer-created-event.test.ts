import { randomInt } from 'node:crypto';
import { customerDetailSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { codeOf, json } from '../support/session-http.js';
import { buildProfileWorld, type ProfileWorld, request } from './customer-profile-fixture.js';

type CustomerEvent = {
  tenantId: string;
  eventType: string;
  payloadVersion: number;
  payload: Record<string, unknown>;
};

let w: ProfileWorld;

const eventsFor = (tenantId: string, customerId?: string) =>
  withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<CustomerEvent>(sql`
        SELECT tenant_id::text AS "tenantId", event_type AS "eventType",
          payload_version AS "payloadVersion", payload
        FROM outbox_events
        WHERE event_type = 'customer.created'
          ${customerId === undefined ? sql`` : sql`AND payload->>'customerId' = ${customerId}`}
        ORDER BY id`)
      ).rows,
  );

const newPhone = () => `0912${String(randomInt(100_000, 999_999)).padStart(6, '0')}`;

beforeAll(async () => {
  w = await buildProfileWorld('customer-created-event');
});
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('customer.created outbox', () => {
  it('writes one tenant-scoped, ids-only event for a manual customer with a phone', async () => {
    const fullName = `Created ${newPhone()}`;
    const phone = newPhone();
    const reply = await request(w, 'owner', 'POST', '/customers', {
      fullName,
      primaryBranchId: w.C,
      phone,
    });
    expect(reply.status, reply.text).toBe(201);
    const id = customerDetailSchema.parse(json(reply.text)).id;
    expect(await eventsFor(w.ta, id)).toEqual([
      {
        tenantId: w.ta,
        eventType: 'customer.created',
        payloadVersion: 1,
        payload: { customerId: id, source: 'manual' },
      },
    ]);
    const payload = (await eventsFor(w.ta, id))[0]!.payload;
    expect(Object.keys(payload).sort()).toEqual(['customerId', 'source']);
    expect(JSON.stringify(payload)).not.toContain(fullName);
    expect(JSON.stringify(payload)).not.toContain(phone);
  });

  it('rolls the event back with a duplicate-phone create and emits nothing for refusals', async () => {
    const phone = newPhone();
    const first = await request(w, 'owner', 'POST', '/customers', {
      fullName: `Holder ${phone}`,
      primaryBranchId: w.C,
      phone,
    });
    expect(first.status, first.text).toBe(201);
    const before = (await eventsFor(w.ta)).length;
    expect(
      codeOf(
        await request(w, 'owner', 'POST', '/customers', {
          fullName: `Duplicate ${phone}`,
          primaryBranchId: w.C,
          phone,
        }),
      ),
    ).toBe('409 PHONE_EXISTS');
    expect(
      codeOf(
        await request(w, 'doctor', 'POST', '/customers', {
          fullName: 'Denied',
          primaryBranchId: w.C,
        }),
      ),
    ).toBe('403 PERMISSION_DENIED');
    expect(
      codeOf(
        // S15-06a: mgrB holds customer.edit at all; editB is the branch-scoped editor.
        await request(w, 'editB', 'POST', '/customers', {
          fullName: 'Uncovered',
          primaryBranchId: w.C,
        }),
      ),
    ).toBe('404 NOT_FOUND');
    expect(
      codeOf(
        await request(w, 'ownerT2', 'POST', '/customers', {
          fullName: 'Foreign',
          primaryBranchId: w.C,
        }),
      ),
    ).toBe('404 NOT_FOUND');
    expect((await eventsFor(w.ta)).length).toBe(before);
  });

  it('writes only in the creating tenant and merge does not create another event', async () => {
    const branch = (
      await withTenant(w.tb, (tx) =>
        tx.execute<{ id: string }>(sql`
      SELECT id FROM branches ORDER BY id LIMIT 1`),
      )
    ).rows[0]!.id;
    const reply = await request(w, 'ownerT2', 'POST', '/customers', {
      fullName: `Tenant B ${newPhone()}`,
      primaryBranchId: branch,
    });
    expect(reply.status, reply.text).toBe(201);
    const id = customerDetailSchema.parse(json(reply.text)).id;
    expect(await eventsFor(w.tb, id)).toEqual([
      {
        tenantId: w.tb,
        eventType: 'customer.created',
        payloadVersion: 1,
        payload: { customerId: id, source: 'manual' },
      },
    ]);
    expect(await eventsFor(w.ta, id)).toEqual([]);

    const create = async (fullName: string, body: Record<string, unknown> = {}) => {
      const created = await request(w, 'owner', 'POST', '/customers', {
        fullName,
        primaryBranchId: w.B,
        ...body,
      });
      expect(created.status, created.text).toBe(201);
      return customerDetailSchema.parse(json(created.text)).id;
    };
    const phone = newPhone();
    const keptId = await create(`Kept ${phone}`, { phone });
    const mergedId = await create(`Merged ${newPhone()}`);
    expect(
      codeOf(await request(w, 'owner', 'POST', `/customers/${mergedId}/phones`, { phone })),
    ).toBe('409 PHONE_EXISTS');
    const beforeMerge = (await eventsFor(w.ta)).length;
    const merged = await request(w, 'owner', 'POST', `/customers/${keptId}/merge`, {
      mergedCustomerId: mergedId,
      keptVersion: 1,
      mergedVersion: 1,
    });
    expect(merged.status, merged.text).toBe(200);
    expect((await eventsFor(w.ta)).length).toBe(beforeMerge);
  });
});
