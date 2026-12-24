// S13-05a: GET /portal/me/packages, /:id and /:id/sessions over real HTTP + database (CLAUDE.md
// invariants 1, 2, 7): own packages only (merged profiles included), no price / note / reason /
// actor / appointment id in any body, an identical 404 for foreign, unknown and malformed ids.
import {
  portalPackageDetailSchema,
  portalPackageListSchema,
  portalPackageSessionListSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMerge } from '../../src/modules/customer/customer-merge.repository.js';
import { convertSessions } from '../../src/modules/customer/packages/customer-package-ledger.repository.js';
import { withTenant } from '../../src/platform/db/index.js';
import type { Reply } from '../support/http.js';
import {
  type BookingWorld,
  bookingWorld,
  json,
  type PortalUser,
} from './portal-booking.fixture.js';
import type { PortalHost } from './portal-flow.fixture.js';
import { mark } from './portal-clinical.fixture.js';
import { packageSeeds } from './portal-packages.fixture.js';

let w: BookingWorld;
let seeds: ReturnType<typeof packageSeeds>;
beforeAll(async () => {
  w = await bookingWorld({ logs: [] });
  seeds = packageSeeds(w);
});
afterAll(async () => {
  await w?.close();
});

const get = (u: PortalUser, path: string, host: PortalHost = u.host) =>
  w.call(host, 'GET', `/portal/me/packages${path}`, { cookie: u.cookie });
const code = (reply: Reply) => json<{ code: string }>(reply).code;
const notFound = (reply: Reply) => {
  const { status } = reply;
  const { code: c, title, detail } = json<Record<string, unknown>>(reply);
  return { status, code: c, title, detail };
};
const today = `(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`;

describe('contract and headers', () => {
  it('401 without a cookie on the three routes; 200 with no-store and no-referrer', async () => {
    const u = await w.newUser();
    const pk = await seeds.pack(u.customerId);
    for (const path of ['', `/${pk.id}`, `/${pk.id}/sessions`]) {
      const anon = await w.call(u.host, 'GET', `/portal/me/packages${path}`);
      expect(anon.status).toBe(401);
      expect(code(anon)).toBe('PORTAL_SESSION_INVALID');
      const ok = await get(u, path);
      expect(ok.status).toBe(200);
      expect(ok.headers['cache-control']).toContain('no-store');
      expect(ok.headers['referrer-policy']).toBe('no-referrer');
    }
    portalPackageListSchema.parse(json(await get(u, '')));
    portalPackageDetailSchema.parse(json(await get(u, `/${pk.id}`)));
    portalPackageSessionListSchema.parse(json(await get(u, `/${pk.id}/sessions`)));
  });

  it('no packages: zero summary and an empty page', async () => {
    const u = await w.newUser();
    expect(json(await get(u, ''))).toEqual({
      summary: { activeCount: 0, usedSessions: 0, totalSessions: 0 },
      items: [],
      nextCursor: null,
    });
  });
});

describe('custom package size (S31-01)', () => {
  it('reads a package of ten lines', async () => {
    const u = await w.newUser();
    const pk = await seeds.pack(u.customerId);
    await withTenant(w.f.ta, async (tx) => {
      for (let i = 1; i < 10; i += 1) {
        const serviceId = uuid();
        await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
          VALUES (${serviceId}::uuid, ${w.f.ta}::uuid, ${`Ten lines ${i}`}, 30)`);
        await tx.execute(sql`INSERT INTO customer_package_items
            (id, tenant_id, package_id, service_id, sessions_included)
          VALUES (${uuid()}::uuid, ${w.f.ta}::uuid, ${pk.id}::uuid, ${serviceId}::uuid, 1)`);
      }
    });
    const reply = await get(u, `/${pk.id}`);
    expect(reply.status).toBe(200);
    expect(portalPackageDetailSchema.parse(json(reply)).items).toHaveLength(10);
  });
});

describe('ownership', () => {
  it('foreign, unknown and malformed ids are the same 404; another tenant Host never serves A', async () => {
    const a = await w.newUser();
    const b = await w.newUser();
    const pk = await seeds.pack(a.customerId);
    const foreign = await get(b, `/${pk.id}`);
    expect(foreign.status).toBe(404);
    const unknown = await get(b, `/${'0190a000-0000-7000-8000-00000000ffff'}`);
    const malformed = await get(b, '/abc');
    expect(notFound(unknown)).toEqual(notFound(foreign));
    expect(notFound(malformed)).toEqual(notFound(foreign));
    expect((await get(b, `/${pk.id}/sessions`)).status).toBe(404);
    expect([401, 404]).toContain((await get(a, `/${pk.id}`, 'b')).status);
  });

  it('a limit=1 walk returns each own package once and the same summary', async () => {
    const a = await w.newUser();
    const b = await w.newUser();
    const own = [await seeds.pack(a.customerId), await seeds.pack(a.customerId)];
    const own3 = await seeds.pack(a.customerId);
    await seeds.pack(b.customerId);
    const ids: string[] = [];
    const summaries: unknown[] = [];
    let cursor: string | null = null;
    do {
      const reply = await get(a, `?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      const page = json<{ summary: unknown; items: { id: string }[]; nextCursor: string | null }>(
        reply,
      );
      ids.push(...page.items.map((i) => i.id));
      summaries.push(page.summary);
      cursor = page.nextCursor;
    } while (cursor);
    expect(ids.sort()).toEqual([...own, own3].map((p) => p.id).sort());
    expect(new Set(summaries.map((s) => JSON.stringify(s))).size).toBe(1);
  });

  it('a malformed cursor is 422 BAD_REQUEST', async () => {
    const u = await w.newUser();
    const reply = await get(u, '?cursor=not-a-cursor');
    expect(reply.status).toBe(422);
    expect(code(reply)).toBe('BAD_REQUEST');
  });

  it('a merged profile package shows under the kept customer', async () => {
    const kept = await w.newUser();
    const merged = await w.newUser();
    const pk = await seeds.pack(merged.customerId, { expiresOnSql: `${today} + 5` });
    await withTenant(w.f.ta, (tx) =>
      applyMerge(tx, {
        keptId: kept.customerId,
        mergedId: merged.customerId,
        actor: { kind: 'system' },
      }),
    );
    const page = json<{ items: { id: string; daysLeft: number | null }[] }>(await get(kept, ''));
    expect(page.items.find((i) => i.id === pk.id)?.daysLeft).toBe(5);
  });
});

describe('status and progress', () => {
  it('cancelled is absent and 404; expiry is by the Vietnam day', async () => {
    const u = await w.newUser();
    const cancelled = await seeds.pack(u.customerId);
    await seeds.setStatus(cancelled.id, 'cancelled');
    const lastDay = await seeds.pack(u.customerId, { expiresOnSql: today });
    const expired = await seeds.pack(u.customerId, { expiresOnSql: `${today} - 1` });
    const list = json<{ items: { id: string; displayStatus: string }[] }>(await get(u, ''));
    expect(list.items.find((i) => i.id === cancelled.id)).toBeUndefined();
    expect((await get(u, `/${cancelled.id}`)).status).toBe(404);
    expect(list.items.find((i) => i.id === lastDay.id)?.displayStatus).toBe('active');
    const gone = json<{ displayStatus: string; upcoming: unknown[] }>(
      await get(u, `/${expired.id}`),
    );
    expect(gone.displayStatus).toBe('expired');
    expect(gone.upcoming).toEqual([]);
  });

  it('remaining 2 / 1 / 0 and a completed package; completed is not in the summary', async () => {
    const u = await w.newUser();
    const two = await seeds.pack(u.customerId, { included: 2 });
    const one = await seeds.pack(u.customerId, { included: 1 });
    const zero = await seeds.pack(u.customerId, { included: 1 });
    await seeds.manualUse(zero, 'seed');
    const done = await seeds.pack(u.customerId, { included: 1 });
    await seeds.manualUse(done, 'seed');
    await seeds.setStatus(done.id, 'completed');
    const status = async (id: string) =>
      json<{ displayStatus: string }>(await get(u, `/${id}`)).displayStatus;
    expect(await status(two.id)).toBe('active');
    expect(await status(one.id)).toBe('near_empty');
    expect(await status(zero.id)).toBe('near_empty');
    expect(await status(done.id)).toBe('completed');
    const { summary } = json<{
      summary: { activeCount: number; usedSessions: number; totalSessions: number };
    }>(await get(u, ''));
    expect(summary).toEqual({ activeCount: 3, usedSessions: 1, totalSessions: 4 });
  });
});

describe('days left (S31-06)', () => {
  type Row = { id: string; daysLeft: number | null };
  const listed = async (u: PortalUser) => json<{ items: Row[] }>(await get(u, '')).items;
  const daysLeftOf = async (u: PortalUser, id: string) =>
    json<Row>(await get(u, `/${id}`)).daysLeft;

  it('counts 0 to 7 Vietnam days; null beyond, without an expiry, once past or completed', async () => {
    const u = await w.newUser();
    const cases: [string, number | null][] = [];
    const add = async (expected: number | null, expiresOnSql?: string) => {
      const pk = await seeds.pack(u.customerId, expiresOnSql ? { expiresOnSql } : {});
      cases.push([pk.id, expected]);
      return pk;
    };
    await add(0, today);
    await add(7, `${today} + 7`);
    await add(null, `${today} + 8`);
    await add(null);
    await add(null, `${today} - 1`);
    const done = await add(null, `${today} + 3`);
    await seeds.setStatus(done.id, 'completed');
    const time = await seeds.pack(u.customerId, { time: true, expiresOnSql: `${today} + 3` });
    cases.push([time.id, 3]);

    const items = await listed(u);
    for (const [id, expected] of cases) {
      expect(items.find((i) => i.id === id)?.daysLeft).toBe(expected);
      expect(await daysLeftOf(u, id)).toBe(expected);
    }
  });

  it('each customer reads only their own expiring package; the other id is the unknown 404', async () => {
    const a = await w.newUser();
    const b = await w.newUser();
    const mine = await seeds.pack(a.customerId, { expiresOnSql: `${today} + 2` });
    const theirs = await seeds.pack(b.customerId, { expiresOnSql: `${today} + 2` });
    expect((await listed(a)).map((i) => [i.id, i.daysLeft])).toEqual([[mine.id, 2]]);
    expect(await daysLeftOf(a, mine.id)).toBe(2);
    const foreign = await get(a, `/${theirs.id}`);
    expect(foreign.status).toBe(404);
    expect(notFound(foreign)).toEqual(
      notFound(await get(a, '/0190a000-0000-7000-8000-00000000ffff')),
    );
  });
});

describe('time packages (S31-03)', () => {
  it('has no totals or remaining, keeps the summary on session packages and shows the next visit', async () => {
    const u = await w.newUser();
    const counted = await seeds.pack(u.customerId, { included: 2 });
    const time = await seeds.pack(u.customerId, { time: true, expiresOnSql: `${today} + 30` });
    for (let i = 0; i < 3; i += 1) await seeds.manualUse(time, `seed-${i}`);
    const visit = await seeds.futureAppointment(u.customerId, { hours: 3000, status: 'confirmed' });

    const list = portalPackageListSchema.parse(json(await get(u, '')));
    expect(list.summary).toEqual({ activeCount: 2, usedSessions: 0, totalSessions: 2 });
    expect(list.items.find((i) => i.id === counted.id)?.totalSessions).toBe(2);
    expect(list.items.find((i) => i.id === time.id)).toMatchObject({
      displayStatus: 'active',
      totalSessions: null,
      usedSessions: 3,
      remainingSessions: null,
      items: [{ sessionsIncluded: null, used: 3, remaining: null }],
    });
    expect(list.items.find((i) => i.id === time.id)?.nextSessionAt).not.toBeNull();
    const detail = portalPackageDetailSchema.parse(json(await get(u, `/${time.id}`)));
    expect(detail.upcoming.map((a) => a.id)).toEqual([visit]);
  });
});

describe('sessions converted to balance (S33-01d)', () => {
  const convert = async (pk: { id: string; itemId: string }, sessions: number) => {
    const result = await withTenant(w.f.ta, (tx) =>
      convertSessions(tx, {
        packageId: pk.id,
        itemId: pk.itemId,
        sessions,
        reason: 'seed',
        actorUserId: w.f.actors.owner.userId,
        postGrant: () => Promise.resolve(null),
      }),
    );
    expect(result.ok).toBe(true);
  };

  it('are neither used nor left, and leave the summary total', async () => {
    const u = await w.newUser();
    const pk = await seeds.pack(u.customerId, { included: 10 });
    await seeds.manualUse(pk, 's1');
    await seeds.manualUse(pk, 's2');
    await convert(pk, 3);

    const listReply = await get(u, '');
    const list = portalPackageListSchema.parse(json(listReply));
    expect(list.summary).toEqual({ activeCount: 1, usedSessions: 2, totalSessions: 7 });
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({
      usedSessions: 2,
      remainingSessions: 5,
      items: [{ sessionsIncluded: 10, used: 2, remaining: 5 }],
    });
    const detailReply = await get(u, `/${pk.id}`);
    expect(portalPackageDetailSchema.parse(json(detailReply))).toMatchObject({
      remainingSessions: 5,
      items: [{ used: 2, remaining: 5 }],
    });
    const sessionsReply = await get(u, `/${pk.id}/sessions`);
    expect(portalPackageSessionListSchema.parse(json(sessionsReply)).items).toHaveLength(2);
    for (const reply of [listReply, detailReply, sessionsReply])
      expect(reply.text).not.toContain('convert');
  });

  it('a fully converted line no longer claims an upcoming visit', async () => {
    const u = await w.newUser();
    const x = await seeds.extras();
    const pk = await seeds.pack(u.customerId, { included: 3 });
    // A second line with sessions left keeps the package active.
    await withTenant(w.f.ta, (tx) =>
      tx.execute(sql`INSERT INTO customer_package_items
          (id, tenant_id, package_id, service_id, sessions_included)
        VALUES (${uuid()}::uuid, ${w.f.ta}::uuid, ${pk.id}::uuid, ${x.serviceId}::uuid, 2)`),
    );
    const visit = await seeds.futureAppointment(u.customerId, { hours: 4000, status: 'confirmed' });
    const read = async () => portalPackageDetailSchema.parse(json(await get(u, `/${pk.id}`)));
    expect((await read()).upcoming.map((a) => a.id)).toEqual([visit]);

    await convert(pk, 3);
    const after = await read();
    expect(after).toMatchObject({ displayStatus: 'active', nextSessionAt: null, upcoming: [] });
  });
});

describe('timeline', () => {
  it('nets a reversal, hides it, and tells auto from manual with the right time', async () => {
    const u = await w.newUser();
    const pk = await seeds.pack(u.customerId, { included: 5 });
    const appt = await seeds.appointment(u.customerId);
    await seeds.autoUse(pk, appt);
    const kept = await seeds.manualUse(pk, 'seed-keep');
    const undone = await seeds.manualUse(pk, 'seed-undo');
    await seeds.reverse(pk, undone, 'seed-reversal');
    const detail = json<{ usedSessions: number }>(await get(u, `/${pk.id}`));
    const page = json<{ items: { id: string; source: string; at: string }[] }>(
      await get(u, `/${pk.id}/sessions`),
    );
    expect(page.items).toHaveLength(detail.usedSessions);
    expect(page.items.map((i) => i.id)).toContain(kept);
    expect(page.items.map((i) => i.id)).not.toContain(undone);
    expect(page.items.map((i) => i.source).sort()).toEqual(['auto', 'manual']);
  });
});

describe('upcoming and nextSessionAt', () => {
  it('only booked, future, own, same-branch visits of a line with sessions left', async () => {
    const u = await w.newUser();
    const other = await w.newUser();
    const x = await seeds.extras();
    const pk = await seeds.pack(u.customerId, { included: 3, branchId: w.f.branchA });
    const empty = await seeds.pack(u.customerId, { included: 1, serviceId: x.serviceId });
    await seeds.manualUse(empty, 'seed');
    const later = await seeds.futureAppointment(u.customerId, { hours: 2000, status: 'confirmed' });
    const soon = await seeds.futureAppointment(u.customerId, { hours: 1000, status: 'confirmed' });
    const hidden = [
      await seeds.futureAppointment(u.customerId, { hours: 1100, status: 'pending' }),
      await seeds.futureAppointment(u.customerId, { hours: 1200, status: 'proposed' }),
      await seeds.futureAppointment(u.customerId, { hours: 1300, status: 'completed' }),
      await seeds.futureAppointment(u.customerId, {
        hours: 1400,
        status: 'confirmed',
        branchId: x.branchId,
      }),
      await seeds.futureAppointment(u.customerId, {
        hours: 1500,
        status: 'confirmed',
        serviceId: x.serviceId,
      }),
      await seeds.futureAppointment(other.customerId, { hours: 1600, status: 'confirmed' }),
    ];
    const detail = json<{ upcoming: { id: string; startsAt: string }[] }>(
      await get(u, `/${pk.id}`),
    );
    expect(detail.upcoming.map((a) => a.id)).toEqual([soon, later]);
    for (const id of hidden) expect(detail.upcoming.map((a) => a.id)).not.toContain(id);
    const list = json<{ items: { id: string; nextSessionAt: string | null }[] }>(await get(u, ''));
    expect(list.items.find((i) => i.id === pk.id)?.nextSessionAt).toBe(
      detail.upcoming[0]!.startsAt,
    );
    expect(list.items.find((i) => i.id === empty.id)?.nextSessionAt).toBeNull();
  });
});

describe('sessions paging', () => {
  it('a limit=1 walk returns every done session once and ends with a null cursor', async () => {
    const u = await w.newUser();
    const pk = await seeds.pack(u.customerId, { included: 5 });
    const used = [
      await seeds.manualUse(pk, 's1'),
      await seeds.manualUse(pk, 's2'),
      await seeds.autoUse(pk, await seeds.appointment(u.customerId)),
    ];
    const ids: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: { items: { id: string }[]; nextCursor: string | null } = json(
        await get(u, `/${pk.id}/sessions?limit=1${cursor ? `&cursor=${cursor}` : ''}`),
      );
      expect(page.items.length).toBeLessThanOrEqual(1);
      ids.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(cursor).toBeNull();
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual([...used].sort());
  });
});

describe('leak guard', () => {
  it('no price, note, reason, creator or appointment id in any body', async () => {
    const u = await w.newUser();
    const leak = mark('LEAK');
    const pk = await seeds.pack(u.customerId, {
      internalNote: leak,
      referencePriceVnd: 123456789,
    });
    const appt = await seeds.appointment(u.customerId);
    await seeds.autoUse(pk, appt);
    await seeds.manualUse(pk, leak);
    const bodies = [
      (await get(u, '')).text,
      (await get(u, `/${pk.id}`)).text,
      (await get(u, `/${pk.id}/sessions`)).text,
    ].join('\n');
    expect(bodies).not.toContain(leak);
    expect(bodies).not.toContain('123456789');
    expect(bodies).not.toContain(appt);
  });
});
