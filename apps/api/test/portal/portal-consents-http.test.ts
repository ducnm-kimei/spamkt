// S13-04a: the portal customer's clinical-view consent over real HTTP + database (CLAUDE.md
// invariants 1, 2, 7, 8): GET/POST /portal/me/consents under the session cookie only. A real
// change appends one `consents` row (customer_app, recorded_by NULL) and one audit row (actor
// customer) in one transaction; repeating the current state writes nothing.
import { randomBytes } from 'node:crypto';
import type { PortalConsents } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { revokeSession } from '../../src/modules/portal/auth/customer-session.repository.js';
import { insertConsent } from '../../src/modules/customer/clinical/consents.repository.js';
import { applyMerge } from '../../src/modules/customer/customer-merge.repository.js';
import { withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import type { Reply } from '../support/http.js';
import { seedExpiredSession } from './portal-account.fixture.js';
import {
  type BookingWorld,
  bookingWorld,
  json,
  type PortalUser,
} from './portal-booking.fixture.js';

let w: BookingWorld;
beforeAll(async () => {
  w = await bookingWorld();
});
afterAll(async () => {
  await w?.close();
});

const setLabel = (value: string | null) =>
  asOwnerTenant(w.f.ta, (c) =>
    c.query('UPDATE portal_settings SET consent_text_version = $1', [value]),
  );
const get = (u: PortalUser) => w.call(u.host, 'GET', '/portal/me/consents', { cookie: u.cookie });
const post = (u: PortalUser, body: unknown) =>
  w.call(u.host, 'POST', '/portal/me/consents', { cookie: u.cookie, body });
const grant = (u: PortalUser, textVersion: string) =>
  post(u, { kind: 'portal_clinical_view', status: 'granted', textVersion });
const withdraw = (u: PortalUser) => post(u, { kind: 'portal_clinical_view', status: 'withdrawn' });
const code = (reply: Reply) => json<{ code: string }>(reply).code;
const consentRows = (customerId: string) =>
  w.rows<{
    status: string;
    textVersion: string;
    method: string;
    recordedBy: string | null;
    branchId: string;
  }>(sql`SELECT status, text_version AS "textVersion", method, recorded_by::text AS "recordedBy",
      branch_id::text AS "branchId" FROM consents
    WHERE customer_id = ${customerId}::uuid AND kind = 'portal_clinical_view'
    ORDER BY created_at, id`);
const auditRows = (customerId: string) =>
  w.rows<{ action: string; actorKind: string; actorId: string; objectId: string; after: unknown }>(
    sql`SELECT action, actor_kind AS "actorKind", actor_id::text AS "actorId",
      object_id::text AS "objectId", "after" FROM audit_logs
    WHERE action IN ('customer.consent_granted', 'customer.consent_withdrawn')
      AND object_id = ${customerId}::uuid ORDER BY created_at, id`,
  );
const expectCounts = async (u: PortalUser, consents: number, audits: number) => {
  expect(await consentRows(u.customerId)).toHaveLength(consents);
  expect(await auditRows(u.customerId)).toHaveLength(audits);
};
/** A staff-recorded clinical_data consent on `customerId` at `branchId`. */
const staffConsent = (
  customerId: string,
  status: 'granted' | 'withdrawn',
  branchId = w.f.branchA,
) =>
  withTenant(w.f.ta, (tx) =>
    insertConsent(tx, {
      customerId,
      branchId,
      status,
      textVersion: 'staff-v1',
      method: 'staff_attested',
      recordedBy: w.f.actors.owner.userId,
    }),
  );
const activeBranches = () =>
  w.rows<{ id: string }>(
    sql`SELECT id::text AS id FROM branches WHERE status = 'active' ORDER BY created_at, id`,
  );

describe('read and grant', () => {
  it('answers empty, then grants once; repeats and concurrent grants write nothing more', async () => {
    await setLabel(null);
    const u = await w.newUser();
    const empty = await get(u);
    expect(empty.status, empty.text).toBe(200);
    expect(empty.headers['cache-control']).toBe('no-store');
    expect(empty.headers['referrer-policy']).toBe('no-referrer');
    expect(json<PortalConsents>(empty)).toEqual({
      portalClinicalView: null,
      clinicalDataGranted: false,
      clinicalViewAllowed: false,
      currentTextVersion: 'system-v1',
    });

    const [first, second] = await Promise.all([grant(u, 'system-v1'), grant(u, 'system-v1')]);
    expect([first.status, second.status], first.text + second.text).toEqual([200, 200]);
    const granted = json<PortalConsents>(first);
    expect(granted.portalClinicalView).toMatchObject({
      status: 'granted',
      textVersion: 'system-v1',
    });
    expect(granted.clinicalViewAllowed).toBe(false);
    const rows = await consentRows(u.customerId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ method: 'customer_app', recordedBy: null });
    const audits = await auditRows(u.customerId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'customer.consent_granted',
      actorKind: 'customer',
      actorId: u.customerId,
      objectId: u.customerId,
      after: { kind: 'portal_clinical_view', method: 'customer_app', textVersion: 'system-v1' },
    });

    const again = await grant(u, 'system-v1');
    expect(again.status).toBe(200);
    expect(json<PortalConsents>(again).portalClinicalView?.status).toBe('granted');
    await expectCounts(u, 1, 1);
  });

  it('refuses a stale label with 409 CONSENT_TEXT_CHANGED and accepts the new one', async () => {
    await setLabel('v1');
    const u = await w.newUser();
    await setLabel('v2');
    const stale = await grant(u, 'v1');
    expect(stale.status).toBe(409);
    expect(code(stale)).toBe('CONSENT_TEXT_CHANGED');
    await expectCounts(u, 0, 0);
    expect((await grant(u, 'v2')).status).toBe(200);
    expect(await consentRows(u.customerId)).toMatchObject([
      { status: 'granted', textVersion: 'v2' },
    ]);
    await expectCounts(u, 1, 1);
  });

  it('re-grants on a new label after the label changed', async () => {
    await setLabel('v1');
    const u = await w.newUser();
    expect((await grant(u, 'v1')).status).toBe(200);
    await setLabel('v2');
    const reply = await grant(u, 'v2');
    expect(reply.status).toBe(200);
    expect(json<PortalConsents>(reply).portalClinicalView?.textVersion).toBe('v2');
    await expectCounts(u, 2, 2);
  });

  it('a malformed stored label: grant 409 CONSENT_TEXT_NOT_CONFIGURED, GET null, withdraw still works', async () => {
    await setLabel('v1');
    const u = await w.newUser();
    expect((await grant(u, 'v1')).status).toBe(200);
    await setLabel('x'.repeat(45));
    const refused = await grant(u, 'v1');
    expect(refused.status).toBe(409);
    expect(code(refused)).toBe('CONSENT_TEXT_NOT_CONFIGURED');
    const read = await get(u);
    expect(json<PortalConsents>(read).currentTextVersion).toBeNull();
    const out = await withdraw(u);
    expect(out.status, out.text).toBe(200);
    expect(json<PortalConsents>(out).portalClinicalView).toMatchObject({
      status: 'withdrawn',
      textVersion: 'v1',
    });
    await expectCounts(u, 2, 2);
  });
});

describe('withdraw', () => {
  it('after a grant appends a withdrawn row on the granted label, with its audit', async () => {
    await setLabel('v1');
    const u = await w.newUser();
    await grant(u, 'v1');
    await setLabel('v2');
    const reply = await withdraw(u);
    expect(reply.status, reply.text).toBe(200);
    expect(await consentRows(u.customerId)).toMatchObject([
      { status: 'granted', textVersion: 'v1' },
      { status: 'withdrawn', textVersion: 'v1', method: 'customer_app', recordedBy: null },
    ]);
    const audits = await auditRows(u.customerId);
    expect(audits.map((a) => a.action)).toEqual([
      'customer.consent_granted',
      'customer.consent_withdrawn',
    ]);
    expect(audits[1]).toMatchObject({ actorKind: 'customer', actorId: u.customerId });
  });

  it('without a grant, or when already withdrawn, answers 200 and writes nothing', async () => {
    await setLabel('v1');
    const u = await w.newUser();
    const none = await withdraw(u);
    expect(none.status).toBe(200);
    expect(json<PortalConsents>(none).portalClinicalView).toBeNull();
    await expectCounts(u, 0, 0);
    await grant(u, 'v1');
    await withdraw(u);
    await expectCounts(u, 2, 2);
    expect((await withdraw(u)).status).toBe(200);
    await expectCounts(u, 2, 2);
  });
});

describe('request and session gate', () => {
  it('rejects a bad body with 400 and writes nothing', async () => {
    await setLabel('v1');
    const u = await w.newUser();
    for (const body of [
      undefined,
      {},
      { status: 'granted' },
      { kind: 'portal_clinical_view', status: 'granted' },
      { kind: 'portal_clinical_view', status: 'granted', textVersion: 'a b' },
      { kind: 'portal_clinical_view', status: 'withdrawn', textVersion: 'v1' },
      { kind: 'clinical_data', status: 'granted', textVersion: 'v1' },
      { kind: 'portal_clinical_view', status: 'granted', textVersion: 'v1', customerId: uuid() },
    ]) {
      const reply = await post(u, body);
      expect(reply.status, JSON.stringify(body)).toBe(400);
      expect(code(reply)).toBe('BAD_REQUEST');
    }
    await expectCounts(u, 0, 0);
  });

  it('refuses a missing, revoked, expired or merged-away session with 401 PORTAL_SESSION_INVALID', async () => {
    await setLabel('v1');
    const revoked = await w.newUser();
    await withTenant(w.f.ta, (tx) => revokeSession(tx, revoked.sessionId, 'logout'));
    const expired = await w.newUser();
    const expiredToken = await seedExpiredSession(w.f.ta, expired.accountId);
    const merged = await w.newUser();
    const kept = uuid();
    await withTenant(w.f.ta, async (tx) => {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        VALUES (${kept}::uuid, ${w.f.ta}::uuid, 'manual', 'Kept profile')`);
      await applyMerge(tx, {
        keptId: kept,
        mergedId: merged.customerId,
        actor: { kind: 'system' },
      });
    });
    for (const [label, cookie, user] of [
      ['no cookie', undefined, revoked],
      ['revoked', revoked.cookie, revoked],
      ['expired', expiredToken, expired],
      ['merged away', merged.cookie, merged],
    ] as const) {
      for (const reply of [
        await w.call('a', 'GET', '/portal/me/consents', {
          ...(cookie === undefined ? {} : { cookie }),
        }),
        await w.call('a', 'POST', '/portal/me/consents', {
          ...(cookie === undefined ? {} : { cookie }),
          body: { kind: 'portal_clinical_view', status: 'granted', textVersion: 'v1' },
        }),
      ]) {
        expect(reply.status, label).toBe(401);
        expect(code(reply), label).toBe('PORTAL_SESSION_INVALID');
      }
      await expectCounts(user, 0, 0);
    }
  });

  it('answers 404 PORTAL_UNAVAILABLE while the portal is disabled and never writes', async () => {
    await setLabel('v1');
    const u = await w.newUser();
    await w.setEnabled('owner', false);
    try {
      for (const reply of [await get(u), await grant(u, 'v1')]) {
        expect(reply.status, reply.text).toBe(404);
        expect(code(reply)).toBe('PORTAL_UNAVAILABLE');
      }
      await expectCounts(u, 0, 0);
    } finally {
      await w.setEnabled('owner', true);
    }
    expect((await grant(u, 'v1')).status).toBe(200);
  });

  it('rejects a cookie of tenant A on tenant B Host with 401 and never writes', async () => {
    await setLabel('v1');
    const u = await w.newUser();
    const reply = await w.call('b', 'POST', '/portal/me/consents', {
      cookie: u.cookie,
      body: { kind: 'portal_clinical_view', status: 'granted', textVersion: 'v1' },
    });
    expect(reply.status).toBe(401);
    expect((await w.call('b', 'GET', '/portal/me/consents', { cookie: u.cookie })).status).toBe(
      401,
    );
    const token = randomBytes(32).toString('base64url');
    expect((await w.call('b', 'GET', '/portal/me/consents', { cookie: token })).status).toBe(401);
    await expectCounts(u, 0, 0);
  });
});

describe('isolation between customers', () => {
  it('writes only the signed-in customer row; another customer is unchanged', async () => {
    await setLabel('v1');
    const a = await w.newUser();
    const other = await w.newUser();
    await grant(other, 'v1');
    await grant(a, 'v1');
    await withdraw(a);
    await expectCounts(a, 2, 2);
    await expectCounts(other, 1, 1);
    expect(json<PortalConsents>(await get(other)).portalClinicalView?.status).toBe('granted');
    expect(json<PortalConsents>(await get(a)).portalClinicalView?.status).toBe('withdrawn');
  });
});

describe('staff clinical_data consent', () => {
  it('clinicalDataGranted follows the newest staff row; clinicalViewAllowed needs both', async () => {
    await setLabel('v1');
    const u = await w.newUser();
    await grant(u, 'v1');
    expect(json<PortalConsents>(await get(u))).toMatchObject({
      clinicalDataGranted: false,
      clinicalViewAllowed: false,
    });
    await staffConsent(u.customerId, 'granted');
    expect(json<PortalConsents>(await get(u))).toMatchObject({
      clinicalDataGranted: true,
      clinicalViewAllowed: true,
    });
    await withdraw(u);
    expect(json<PortalConsents>(await get(u))).toMatchObject({
      clinicalDataGranted: true,
      clinicalViewAllowed: false,
    });
    await grant(u, 'v1');
    await staffConsent(u.customerId, 'withdrawn');
    expect(json<PortalConsents>(await get(u))).toMatchObject({
      clinicalDataGranted: false,
      clinicalViewAllowed: false,
    });
    await staffConsent(u.customerId, 'granted');
    expect(json<PortalConsents>(await get(u)).clinicalViewAllowed).toBe(true);
  });

  it('counts a clinical_data consent recorded on a profile merged into the customer', async () => {
    await setLabel('v1');
    const u = await w.newUser();
    const mergedId = uuid();
    await withTenant(w.f.ta, async (tx) => {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        VALUES (${mergedId}::uuid, ${w.f.ta}::uuid, 'manual', 'Merged-in profile')`);
    });
    await staffConsent(mergedId, 'granted');
    await withTenant(w.f.ta, (tx) =>
      applyMerge(tx, { keptId: u.customerId, mergedId, actor: { kind: 'system' } }),
    );
    expect(json<PortalConsents>(await get(u)).clinicalDataGranted).toBe(true);
  });
});

describe('branch of the consent row', () => {
  it("uses the staff consent's branch when it exists, else the earliest active branch", async () => {
    await setLabel('v1');
    const branches = await activeBranches();
    expect(branches.length).toBeGreaterThanOrEqual(2);
    const earliest = branches[0]!.id;
    const later = branches.find((b) => b.id !== earliest)!.id;

    const withStaff = await w.newUser();
    await staffConsent(withStaff.customerId, 'granted', later);
    expect((await grant(withStaff, 'v1')).status).toBe(200);
    expect((await consentRows(withStaff.customerId))[0]!.branchId).toBe(later);

    const alone = await w.newUser();
    expect((await grant(alone, 'v1')).status).toBe(200);
    expect((await consentRows(alone.customerId))[0]!.branchId).toBe(earliest);
  });

  it('rolls the consent row back when the audit write fails: 500, nothing written', async () => {
    await setLabel('v1');
    const u = await w.newUser();
    const spy = vi.spyOn(AuditWriter.prototype, 'record').mockRejectedValueOnce(new Error('audit'));
    const reply = await grant(u, 'v1').finally(() => spy.mockRestore());
    expect(reply.status, reply.text).toBe(500);
    await expectCounts(u, 0, 0);
    expect((await grant(u, 'v1')).status).toBe(200);
    await expectCounts(u, 1, 1);
  });
});
