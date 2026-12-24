// S24-03a2: POST /customers/:id/portal/code/:codeId/reveal over real HTTP + database (CLAUDE.md
// invariants 1, 2, 7, 8). Only a holder of customer.portal_code_view (Owner, Manager) reads the
// counter code; every read is audited and the code never reaches an audit row, log or outbox payload.
import { portalStaffCodeSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import { codeOf, json } from '../support/session-http.js';
import { seedCounterCode } from './counter-code.fixture.js';
import { portalStaffWorld, type PortalStaffWorld } from './portal-staff.fixture.js';

let w: PortalStaffWorld;
let phoneSeq = 0;
const freshPhone = () => `+84914${String(100000 + (phoneSeq++ % 899999))}`;

beforeAll(async () => {
  w = await portalStaffWorld();
}, 120_000);
afterAll(async () => {
  await w?.close();
});

const portalCall = (path: string, body: unknown) =>
  send(w.world.server.port, 'POST', `${w.host}:${w.world.server.port}`, path, {
    body: JSON.stringify(body),
  });
const fresh = async (name: string) => {
  const customer = await w.makeCustomerWithPhone(freshPhone(), name);
  const issue = async (key: 'owner' | 'mgrB' = 'owner') => {
    const reply = await w.call(key, 'POST', `/customers/${customer.customerId}/portal/code`, {
      purpose: 'register',
    });
    expect(reply.status, reply.text).toBe(201);
    return portalStaffCodeSchema.parse(json(reply.text));
  };
  const reveal = (key: Parameters<PortalStaffWorld['call']>[0], codeId: string, id?: string) =>
    w.call(key, 'POST', `/customers/${id ?? customer.customerId}/portal/code/${codeId}/reveal`, {});
  return { ...customer, issue, reveal };
};
const auditRows = (codeId: string) =>
  withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{
      objectId: string;
      actorId: string;
      customerId: string | null;
      text: string;
    }>(sql`
      SELECT object_id::text AS "objectId", actor_id::text AS "actorId",
        after->>'customerId' AS "customerId", audit_logs::text AS text
      FROM audit_logs WHERE action = 'portal.code_revealed' AND object_id = ${codeId}::uuid`);
    return rows;
  });

describe('POST /customers/:id/portal/code/:codeId/reveal', () => {
  it('lets Owner and Manager read a live code, which verifies; two reads leave two audit rows', async () => {
    const c = await fresh('Reveal ok');
    const issued = await c.issue('owner');
    expect(issued.masked).toBe('XXXXXX');
    const first = await c.reveal('owner', issued.codeId);
    expect(first.status, first.text).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    const body = json(first.text) as { code: string; expiresAt: string };
    expect(body.code).toMatch(/^\d{6}$/);
    expect(body.expiresAt).toBe(issued.expiresAt);
    const second = await c.reveal('mgrB', issued.codeId);
    expect(second.status, second.text).toBe(200);
    expect((json(second.text) as { code: string }).code).toBe(body.code);

    const rows = await auditRows(issued.codeId);
    expect(rows).toHaveLength(2);
    // Q-88: every view is audited with the customer id.
    expect(rows.map((r) => r.customerId)).toEqual([c.customerId, c.customerId]);
    expect(new Set(rows.map((r) => r.actorId))).toEqual(
      new Set([w.actors.owner.userId, w.actors.mgrB.userId]),
    );
    const outbox = await withTenant(w.ta, async (tx) => {
      const { rows: out } = await tx.execute<{ payload: string }>(sql`
        SELECT payload::text AS payload FROM outbox_events WHERE tenant_id = ${w.ta}::uuid`);
      return out.map((r) => r.payload).join('\n');
    });
    expect(rows.map((r) => r.text).join('\n')).not.toContain(body.code);
    expect(w.logs.join('\n')).not.toContain(body.code);
    expect(outbox).not.toContain(body.code);

    const verified = await portalCall('/portal/auth/verify', {
      phone: c.phone,
      purpose: 'register',
      code: body.code,
    });
    expect(verified.status, verified.text).toBe(200);
    // Consumed: the code is gone for everyone.
    expect(codeOf(await c.reveal('owner', issued.codeId))).toBe('409 PORTAL_CODE_UNAVAILABLE');
  });

  it('answers 403 without customer.portal_code_view (Sale, custom role)', async () => {
    const c = await fresh('Reveal 403');
    const issued = await c.issue('owner');
    const custom = await w.createStaff('Portal invite only', [
      { permission: 'customer.view', scope: 'all' },
      { permission: 'customer.portal_invite', scope: 'all' },
    ]);
    for (const reply of [
      await c.reveal('saleB', issued.codeId),
      await w.callAs(
        custom.actor,
        'POST',
        `/customers/${c.customerId}/portal/code/${issued.codeId}/reveal`,
        {},
      ),
    ])
      expect(codeOf(reply), reply.text).toBe('403 PERMISSION_DENIED');
    expect(await auditRows(issued.codeId)).toHaveLength(0);
  });

  it('answers 404 for another tenant, an unknown customer, a bad uuid and another customer’s code', async () => {
    const c = await fresh('Reveal 404');
    const other = await fresh('Reveal 404 other');
    const issued = await c.issue('owner');
    expect(codeOf(await c.reveal('ownerT2', issued.codeId))).toBe('404 NOT_FOUND');
    expect(codeOf(await c.reveal('owner', issued.codeId, uuidv7()))).toBe('404 NOT_FOUND');
    expect(codeOf(await c.reveal('owner', 'not-a-uuid'))).toBe('404 NOT_FOUND');
    expect(codeOf(await c.reveal('owner', uuidv7()))).toBe('404 NOT_FOUND');
    expect(codeOf(await other.reveal('owner', issued.codeId))).toBe('404 NOT_FOUND');
    expect(await auditRows(issued.codeId)).toHaveLength(0);
  });

  it('answers 409 PORTAL_CODE_UNAVAILABLE for a replaced or expired code', async () => {
    const c = await fresh('Reveal 409');
    const old = await c.issue('owner');
    const next = await c.issue('owner');
    expect(codeOf(await c.reveal('owner', old.codeId))).toBe('409 PORTAL_CODE_UNAVAILABLE');
    expect((await c.reveal('owner', next.codeId)).status).toBe(200);
    // The table refuses UPDATE of expires_at, so the expired, still-retained row is inserted.
    const expired = await seedCounterCode({
      tenantId: w.ta,
      customerId: c.customerId,
      issuedBy: w.actors.owner.userId,
      ageMinutes: 20,
      lifetimeMinutes: 5,
      retained: true,
    });
    expect(codeOf(await c.reveal('owner', expired))).toBe('409 PORTAL_CODE_UNAVAILABLE');
    expect(await auditRows(old.codeId)).toHaveLength(0);
    expect(await auditRows(expired)).toHaveLength(0);
  });
});
