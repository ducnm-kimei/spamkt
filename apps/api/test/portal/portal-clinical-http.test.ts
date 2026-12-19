// S13-04b: GET /portal/me/packages/:id/clinical over real HTTP + database (CLAUDE.md invariants 1, 2,
// 7, 8): both consents granted, then the customer's skin profile and, per package session, the
// metrics, notes and photos marked `customer` (photo URLs signed for at most 300 s), with one audit
// row (actor customer) in the same transaction. Everything else is the same 404 or a 403.
import { portalClinicalViewSchema, type PortalClinicalView } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { reverseUsage } from '../../src/modules/customer/packages/customer-package-ledger.repository.js';
import { applyMerge } from '../../src/modules/customer/customer-merge.repository.js';
import { revokeSession } from '../../src/modules/portal/auth/customer-session.repository.js';
import { withTenant } from '../../src/platform/db/index.js';
import type { Reply } from '../support/http.js';
import {
  type BookingWorld,
  bookingWorld,
  json,
  type PortalUser,
} from './portal-booking.fixture.js';
import { clinicalSeeds, mark } from './portal-clinical.fixture.js';

const logs: string[] = [];
let w: BookingWorld;
let seeds: ReturnType<typeof clinicalSeeds>;
beforeAll(async () => {
  w = await bookingWorld({ logs });
  seeds = clinicalSeeds(w);
});
afterAll(async () => {
  await w?.close();
});

const view = (u: PortalUser, packageId: string) =>
  w.call(u.host, 'GET', `/portal/me/packages/${packageId}/clinical`, { cookie: u.cookie });
const code = (reply: Reply) => json<{ code: string }>(reply).code;
const body = (reply: Reply) => json<PortalClinicalView>(reply);
const audits = (customerId: string) =>
  w.rows<{ actorKind: string; actorId: string; objectId: string; after: { itemIds: string[] } }>(
    sql`SELECT actor_kind AS "actorKind", actor_id::text AS "actorId",
      object_id::text AS "objectId", "after" FROM audit_logs
    WHERE action = 'customer.clinical_viewed' AND object_id = ${customerId}::uuid
    ORDER BY created_at, id`,
  );
/** The 404 a client sees, without per-request noise. */
const notFound = (reply: Reply) => {
  const { status } = reply;
  const { code: c, title, detail } = json<Record<string, unknown>>(reply);
  return { status, code: c, title, detail };
};

describe('both consents granted', () => {
  it('returns only the package sessions, only customer-visible items, signed URLs and one audit row', async () => {
    const { u, pk } = await seeds.consentedUser();
    const show = { note: mark('SHOW'), profile: mark('SHOW') };
    const leak = { note: mark('LEAK'), outside: mark('SHOW') };
    await seeds.seedProfile(u.customerId, show.profile);

    const s1 = await seeds.appointment(u.customerId);
    await seeds.autoUse(pk, s1);
    const note1 = await seeds.seedNote(u.customerId, s1, show.note, 'customer');
    const photo1 = await seeds.seedPhoto(u.customerId, s1, 'customer');
    const metrics1 = await seeds.seedMetrics(u.customerId, s1, 72);

    const s2 = await seeds.appointment(u.customerId);
    await seeds.autoUse(pk, s2);
    await seeds.seedNote(u.customerId, s2, leak.note, 'internal');
    await seeds.seedPhoto(u.customerId, s2, null); // no visibility row = internal

    const s3 = await seeds.appointment(u.customerId); // not in the package
    await seeds.seedNote(u.customerId, s3, leak.outside, 'customer');

    const reply = await view(u, pk.id);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.headers['referrer-policy']).toBe('no-referrer');
    const result = portalClinicalViewSchema.parse(body(reply));
    expect(result.packageId).toBe(pk.id);
    expect(result.profile).toMatchObject({ skinCondition: show.profile });
    expect(result.sessions).toHaveLength(1);
    const [session] = result.sessions;
    expect(session!.appointmentId).toBe(s1);
    expect(session!.metrics).toEqual({ skinScore: 72, pigmentLevel: 'low' });
    expect(session!.notes.map((n) => [n.id, n.body])).toEqual([[note1, show.note]]);
    expect(session!.photos.map((p) => p.id)).toEqual([photo1]);

    const photo = session!.photos[0]!;
    expect(Number(new URL(photo.url).searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(300);
    const left = Date.parse(photo.expiresAt) - Date.now();
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(300_000);

    for (const forbidden of [
      leak.note,
      leak.outside,
      '"visibility"',
      'storageKey',
      'sizeBytes',
      'branchId',
      'author',
      'Portal tech',
      'Portal owner',
    ])
      expect(reply.text, forbidden).not.toContain(forbidden);

    const rows = await audits(u.customerId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorKind: 'customer',
      actorId: u.customerId,
      objectId: u.customerId,
    });
    expect([...rows[0]!.after.itemIds].sort()).toEqual([note1, photo1, metrics1].sort());
  });

  it('answers 200 with no sessions and one audit row with no ids when only internal items exist; logs stay clean', async () => {
    const { u, pk } = await seeds.consentedUser();
    const secret = mark('LEAK');
    const s = await seeds.appointment(u.customerId);
    await seeds.autoUse(pk, s);
    await seeds.seedNote(u.customerId, s, secret, 'internal');
    await seeds.seedPhoto(u.customerId, s, 'internal');
    const reply = await view(u, pk.id);
    expect(reply.status, reply.text).toBe(200);
    expect(body(reply)).toEqual({ packageId: pk.id, profile: null, sessions: [] });
    const rows = await audits(u.customerId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.after.itemIds).toEqual([]);
    const text = logs.join('\n');
    for (const forbidden of ['SHOW-', secret, 'X-Amz', u.cookie])
      expect(text, forbidden).not.toContain(forbidden);
  });

  it('does not return a reversed auto usage or a note without an appointment', async () => {
    const { u, pk } = await seeds.consentedUser();
    const s = await seeds.appointment(u.customerId);
    const usageId = await seeds.autoUse(pk, s);
    await seeds.seedNote(u.customerId, s, mark('SHOW'), 'customer');
    await seeds.seedNote(u.customerId, null, mark('SHOW'), 'customer');
    await withTenant(w.f.ta, (tx) =>
      reverseUsage(tx, {
        packageId: pk.id,
        usageId,
        reason: 'undo',
        actorUserId: w.f.actors.owner.userId,
      }),
    );
    const reply = await view(u, pk.id);
    expect(reply.status, reply.text).toBe(200);
    expect(body(reply).sessions).toEqual([]);
  });

  it("returns a merged-in child's note on a package session, not the child's skin profile", async () => {
    const u = await w.newUser();
    const child = uuid();
    await withTenant(w.f.ta, (tx) =>
      tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        VALUES (${child}::uuid, ${w.f.ta}::uuid, 'manual', 'Merged-in profile')`),
    );
    await seeds.staffConsent(child);
    const pk = await seeds.pack(u.customerId);
    const s = await seeds.appointment(child);
    await seeds.autoUse(pk, s);
    const text = mark('SHOW');
    const noteId = await seeds.seedNote(child, s, text, 'customer');
    await seeds.seedProfile(child, mark('LEAK'));
    await withTenant(w.f.ta, (tx) =>
      applyMerge(tx, { keptId: u.customerId, mergedId: child, actor: { kind: 'system' } }),
    );
    await seeds.portalConsent(u, 'granted');
    const reply = await view(u, pk.id);
    expect(reply.status, reply.text).toBe(200);
    const result = body(reply);
    expect(result.profile).toBeNull();
    expect(result.sessions.flatMap((x) => x.notes.map((n) => [n.id, n.body]))).toEqual([
      [noteId, text],
    ]);
    expect(reply.text).not.toContain('LEAK-');
  });
});

describe('consents required', () => {
  const visible = async (u: PortalUser) => {
    const pk = await seeds.pack(u.customerId);
    const s = await seeds.appointment(u.customerId);
    await seeds.autoUse(pk, s);
    await seeds.seedNote(u.customerId, s, mark('SHOW'), 'customer');
    await seeds.seedPhoto(u.customerId, s, 'customer');
    return pk;
  };
  it.each([
    ['neither', false, false],
    ['only the staff consent', true, false],
    ['only the portal consent', false, true],
  ])(
    '403 CONSENT_REQUIRED with %s: nothing read, signed or audited',
    async (_label, staff, portal) => {
      const u = await w.newUser();
      // The staff consent is granted first so the guard trigger lets the items be seeded.
      await seeds.staffConsent(u.customerId);
      if (portal) await seeds.portalConsent(u, 'granted');
      const pk = await visible(u);
      if (!staff) await seeds.staffConsent(u.customerId, 'withdrawn');
      const reply = await view(u, pk.id);
      expect(reply.status, reply.text).toBe(403);
      expect(code(reply)).toBe('CONSENT_REQUIRED');
      for (const forbidden of ['"url"', 'X-Amz', 'SHOW'])
        expect(reply.text).not.toContain(forbidden);
      expect(await audits(u.customerId)).toHaveLength(0);
    },
  );

  it.each(['portal', 'staff'] as const)('403 after the %s consent is withdrawn', async (which) => {
    const u = await w.newUser();
    await seeds.staffConsent(u.customerId);
    await seeds.portalConsent(u, 'granted');
    const pk = await visible(u);
    expect((await view(u, pk.id)).status).toBe(200);
    if (which === 'portal') await seeds.portalConsent(u, 'withdrawn');
    else await seeds.staffConsent(u.customerId, 'withdrawn');
    const reply = await view(u, pk.id);
    expect(reply.status, reply.text).toBe(403);
    expect(code(reply)).toBe('CONSENT_REQUIRED');
    expect(reply.text).not.toContain('X-Amz');
    expect(await audits(u.customerId)).toHaveLength(1); // only the first, successful read
  });
});

describe('one identical 404', () => {
  it('malformed, unknown, cancelled and another customer package are indistinguishable, with or without consents', async () => {
    const { u, pk } = await seeds.consentedUser();
    const cancelled = await seeds.pack(u.customerId, 'cancelled');
    const other = await w.newUser();
    const otherPack = await seeds.pack(other.customerId);
    const bare = await w.newUser(); // no consents: the answer is still 404, not 403
    const replies = [
      await view(u, 'not-a-uuid'),
      await view(u, uuid()),
      await view(u, cancelled.id),
      await view(u, otherPack.id),
      await view(bare, otherPack.id),
      await view(bare, uuid()),
    ];
    for (const reply of replies) expect(reply.status, reply.text).toBe(404);
    const first = notFound(replies[0]!);
    for (const reply of replies) expect(notFound(reply)).toEqual(first);
    expect((await view(u, pk.id)).status).toBe(200);
    expect(await audits(u.customerId)).toHaveLength(1); // the one 200 above
    expect(await audits(bare.customerId)).toHaveLength(0);
  });

  it("does not show tenant A's package to a tenant B customer", async () => {
    const { pk } = await seeds.consentedUser();
    const b = await w.newUser('b');
    const reply = await view(b, pk.id);
    expect(reply.status, reply.text).toBe(404);
    expect(await audits(b.customerId)).toHaveLength(0);
  });
});

describe('session cookie', () => {
  it('401 PORTAL_SESSION_INVALID without a cookie, with a revoked one and on another tenant Host', async () => {
    const { u, pk } = await seeds.consentedUser();
    const noCookie = await w.call(u.host, 'GET', `/portal/me/packages/${pk.id}/clinical`);
    expect(noCookie.status).toBe(401);
    expect(code(noCookie)).toBe('PORTAL_SESSION_INVALID');

    const crossTenant = await w.call('b', 'GET', `/portal/me/packages/${pk.id}/clinical`, {
      cookie: u.cookie,
    });
    expect(crossTenant.status).toBe(401);
    expect(code(crossTenant)).toBe('PORTAL_SESSION_INVALID');

    const revoked = await w.newUser();
    await withTenant(w.f.ta, (tx) => revokeSession(tx, revoked.sessionId, 'logout'));
    const reply = await view(revoked, pk.id);
    expect(reply.status).toBe(401);
    expect(code(reply)).toBe('PORTAL_SESSION_INVALID');
    expect(await audits(u.customerId)).toHaveLength(0);
  });
});

describe('audit failure', () => {
  it('is 500 without data and leaves no audit row', async () => {
    const { u, pk } = await seeds.consentedUser();
    const s = await seeds.appointment(u.customerId);
    await seeds.autoUse(pk, s);
    await seeds.seedNote(u.customerId, s, mark('SHOW'), 'customer');
    const original = AuditWriter.prototype.record;
    const spy = vi.spyOn(AuditWriter.prototype, 'record').mockImplementation(function (
      this: AuditWriter,
      ...args: Parameters<AuditWriter['record']>
    ) {
      if (args[1].action === 'customer.clinical_viewed') throw new Error('AUDIT_DOWN');
      return original.apply(this, args);
    });
    let reply: Reply;
    try {
      reply = await view(u, pk.id);
    } finally {
      spy.mockRestore();
    }
    expect(reply.status).toBe(500);
    expect(reply.text).not.toContain('SHOW-');
    expect(reply.text).not.toContain('X-Amz');
    expect(await audits(u.customerId)).toHaveLength(0);
    expect((await view(u, pk.id)).status).toBe(200);
    expect(await audits(u.customerId)).toHaveLength(1);
  });
});
