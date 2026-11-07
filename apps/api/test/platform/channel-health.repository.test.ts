// S2-18c (US-ADM-07, Q-25 (b), brainstorm D5/D7): the Super Admin channel health reads, as
// spa_platform (withPlatform), over data written ONLY through the real writers of phase b
// (createChannelAccount, the status ingest handler, touchLastEvent, markChannelAccountRemoved,
// all inside withTenant). The platform-wide overview includes every other suite's accounts, so it
// is checked against the per-tenant list of the same instant, and per tenant exactly.
import {
  isProbeUnconfirmed,
  type PlatformChannelHealthFilter,
  type PlatformChannelHealthQuery,
  sessionStatusEventSchema,
  SESSION_STATES,
  type SessionState,
} from '@spamkt/shared';
import { setTimeout as sleep } from 'node:timers/promises';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, users } from '../../src/db/schema/index.js';
import {
  createChannelAccount,
  markChannelAccountRemoved,
} from '../../src/modules/channel/channel-account.repository.js';
import { listChannelHealth } from '../../src/modules/channel/channel-health.repository.js';
import { createIngestProcessor } from '../../src/modules/channel/inbound/ingest.js';
import {
  createStatusHandler,
  createStatusLogger,
  touchLastEvent,
} from '../../src/modules/channel/inbound/status-ingest.js';
import type { StreamRecord } from '../../src/modules/channel/inbound/stream-record.js';
import {
  listTenants,
  overview,
  tenantAccounts,
} from '../../src/modules/platform/channel-health/channel-health.repository.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, withPlatform, withTenant } from '../../src/platform/db/index.js';
import { freshSlug, setTenantStatus } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

// Every instant is in the past of the database clock: recent_drops keeps the drops of now() - 24 h.
const T = Date.now() - 5_000;
const asOf = new Date(T);
const ago = (ms: number) => new Date(T - ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const run = uuidv7().replaceAll('-', '').slice(-10);
const ingest = createIngestProcessor({
  status: createStatusHandler(createStatusLogger('silent')),
});

type Tenant = { id: string; name: string; slug: string; userId: string; branchId: string };
async function tenant(label: string): Promise<Tenant> {
  const name = `Spa ${run}${label}`;
  const slug = freshSlug();
  const id = await createTestTenant(name, uuidv7(), slug);
  const userId = uuidv7();
  const branchId = uuidv7();
  await withTenant(id, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId: id, name: `Branch ${branchId}` });
    await tx.insert(users).values({
      id: userId,
      tenantId: id,
      fullName: `Owner ${userId}`,
      email: `${userId}@example.vn`,
    });
  });
  return { id, name, slug, userId, branchId };
}
async function account(t: Tenant): Promise<string> {
  const made = await withTenant(t.id, (tx) =>
    createChannelAccount(
      tx,
      { tenantId: t.id, branchId: t.branchId, createdBy: t.userId, kind: 'zalo_personal' },
      10,
    ),
  );
  if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  return made.id;
}
let seq = 0;
async function status(
  t: Tenant,
  accountId: string,
  state: SessionState,
  at: string,
  extra: { lastProbeAt?: string | null; reason?: string | null; closeCode?: number | null } = {},
) {
  const event = sessionStatusEventSchema.parse({
    type: 'status',
    tenantId: t.id,
    channelAccountId: accountId,
    state,
    at,
    lastProbeAt: extra.lastProbeAt === undefined ? at : extra.lastProbeAt,
    reason: extra.reason ?? null,
    closeCode: extra.closeCode ?? null,
  });
  const record: StreamRecord = {
    streamKey: `test:${accountId}`,
    id: `${T}-${++seq}`,
    streamAt: new Date(at),
    channelAccountId: accountId,
    tenantId: t.id,
    appendId: uuidv7(),
    kind: 'event',
    eventType: 'status',
    rawAppendId: null,
    payload: event,
  };
  expect(await ingest(record)).toEqual({ kind: 'ack' });
}
const touch = (t: Tenant, accountId: string, at: string) =>
  withTenant(t.id, (tx) => touchLastEvent(tx, accountId, at));

let A: Tenant; // suspended: one account dropped to disconnected
let B: Tenant; // all connected, fresh probes
let C: Tenant; // taken_over, a connected account probed 4 minutes ago, drops, every state
let D: Tenant; // no account
const ids: Record<string, string> = {};
const zero = () => Object.fromEntries(SESSION_STATES.map((s) => [s, 0]));
const time = (v: string | null) => (v === null ? null : Date.parse(v));

beforeAll(async () => {
  [A, B, C, D] = await Promise.all([
    tenant(' suspended'),
    tenant(' good'),
    tenant('_%bad'),
    tenant(' empty'),
  ]);
  ids.a1 = await account(A);
  await status(A, ids.a1, 'connecting', ago(3 * HOUR));
  await status(A, ids.a1, 'connected', ago(2 * HOUR));
  await status(A, ids.a1, 'disconnected', ago(HOUR), {
    reason: 'listener_closed',
    closeCode: 1006,
  });
  await setTenantStatus(A.id, 'suspended');

  ids.b1 = await account(B);
  ids.b2 = await account(B);
  await status(B, ids.b1, 'connected', ago(HOUR), { lastProbeAt: ago(30_000) });
  await status(B, ids.b2, 'connected', ago(HOUR), { lastProbeAt: ago(MIN) });
  // b1: an advance of 30 s is not copied (the platform keeps the previous instant);
  // b2: an advance of 2 minutes is.
  await touch(B, ids.b1, ago(5 * MIN));
  await touch(B, ids.b1, ago(5 * MIN - 30_000));
  await touch(B, ids.b2, ago(10 * MIN));
  await touch(B, ids.b2, ago(8 * MIN));

  for (const key of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']) ids[key] = await account(C);
  await status(C, ids.c1!, 'connected', ago(3 * HOUR));
  await status(C, ids.c1!, 'taken_over', ago(2 * HOUR), {
    reason: 'listener_closed',
    closeCode: 3000,
  });
  await status(C, ids.c2!, 'connected', ago(50 * MIN));
  await status(C, ids.c2!, 'disconnected', ago(40 * MIN), { reason: 'probe_timeout' });
  await status(C, ids.c2!, 'connected', ago(20 * MIN), { lastProbeAt: ago(4 * MIN) });
  await status(C, ids.c3!, 'connected', ago(HOUR));
  await status(C, ids.c4!, 'blocked', ago(HOUR), { lastProbeAt: null });
  await status(C, ids.c5!, 'connecting', ago(HOUR), { lastProbeAt: null });
  // c6 stays qr_required (creation default); c3 is removed: never counted.
  await withTenant(C.id, (tx) => markChannelAccountRemoved(tx, ids.c3!));
});
afterAll(closeDatabase);

const ours = (items: { tenantId: string }[]) =>
  items.filter((i) => [A.id, B.id, C.id, D.id].includes(i.tenantId)).map((i) => i.tenantId);
const listAll = async (query: Omit<PlatformChannelHealthQuery, 'limit'> & { limit?: number }) => {
  const seen: Awaited<ReturnType<typeof listTenants>>['items'] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 1000; page++) {
    const result = await withPlatform((tx) =>
      listTenants(tx, { limit: 50, ...query, ...(cursor === undefined ? {} : { cursor }) }, asOf),
    );
    seen.push(...result.items);
    if (result.nextCursor === null) return seen;
    cursor = result.nextCursor;
  }
  throw new Error('too many pages');
};
const list = (filter: PlatformChannelHealthFilter, q = run) => listAll({ filter, q }).then(ours);
const ownHealth = (t: Tenant) =>
  withTenant(t.id, (tx) =>
    listChannelHealth(
      tx,
      {
        userId: t.userId,
        scope: verifiedScope({ all: true, branchIds: [], assigned: false, own: false }),
      },
      { limit: 50, asOf },
    ),
  );

describe('platform channel health repository', () => {
  it('aggregates one tenant exactly: states, unconfirmed, drops, last events', async () => {
    const items = await listAll({ filter: 'all', q: run });
    const byId = new Map(items.map((i) => [i.tenantId, i]));
    expect(byId.get(A.id)).toMatchObject({
      name: A.name,
      slug: A.slug,
      status: 'suspended',
      accounts: 1,
      byState: { ...zero(), disconnected: 1 },
      unconfirmed: 0,
      drops24h: 1,
      lastEventNewest: null,
      lastEventOldest: null,
    });
    const b = byId.get(B.id)!;
    expect(b).toMatchObject({
      status: 'active',
      accounts: 2,
      byState: { ...zero(), connected: 2 },
      unconfirmed: 0,
      drops24h: 0,
    });
    expect(time(b.lastEventNewest)).toBe(Date.parse(ago(5 * MIN)));
    expect(time(b.lastEventOldest)).toBe(Date.parse(ago(8 * MIN)));
    expect(byId.get(C.id)).toMatchObject({
      accounts: 5,
      byState: {
        qr_required: 1,
        connecting: 1,
        connected: 1,
        disconnected: 0,
        taken_over: 1,
        blocked: 1,
      },
      unconfirmed: 1,
      drops24h: 2,
      lastEventNewest: null,
      lastEventOldest: null,
    });
    // Only directory and health fields: never a branch, Zalo name or id.
    expect(Object.keys(b).sort()).toEqual(
      [
        'accounts',
        'byState',
        'drops24h',
        'lastEventNewest',
        'lastEventOldest',
        'name',
        'slug',
        'status',
        'tenantId',
        'unconfirmed',
      ].sort(),
    );
  });

  it('a tenant without accounts is not listed, even with filter=all', async () => {
    expect(await list('all')).not.toContain(D.id);
    expect((await list('all')).sort()).toEqual([A.id, B.id, C.id].sort());
  });

  it.each<[PlatformChannelHealthFilter, () => string[]]>([
    ['unhealthy', () => [A.id, C.id]],
    ['taken_over', () => [C.id]],
    ['unconfirmed', () => [C.id]],
    ['connected', () => [B.id, C.id]],
    ['disconnected', () => [A.id]],
    ['blocked', () => [C.id]],
    ['connecting', () => [C.id]],
    ['qr_required', () => [C.id]],
  ])('filter=%s', async (filter, expected) => {
    expect((await list(filter)).sort()).toEqual(expected().sort());
  });

  it('matches q on name or slug, with %, _ and \\ literal', async () => {
    expect(await list('all', B.slug)).toEqual([B.id]);
    expect(await list('all', B.slug.toUpperCase())).toEqual([B.id]);
    expect(await list('all', `${run} GOOD`)).toEqual([B.id]);
    expect(await list('all', `${run}_`)).toEqual([C.id]); // `_` as a wildcard would match all
    expect(await list('all', `_%bad`)).toEqual([C.id]);
    expect(await list('all', `%${run}`)).toEqual([]); // `%` as a wildcard would match all
    expect(await list('all', `${run}%d`)).toEqual([]);
    expect(await list('all', `${run}\\`)).toEqual([]);
  });

  it('pages tenants by id descending without duplicates or gaps', async () => {
    const pages: string[][] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await withPlatform((tx) =>
        listTenants(
          tx,
          { filter: 'all', q: run, limit: 1, ...(cursor === undefined ? {} : { cursor }) },
          asOf,
        ),
      );
      pages.push(page.items.map((i) => i.tenantId));
      if (page.nextCursor === null) break;
      expect(page.nextCursor).toBe(page.items.at(-1)!.tenantId);
      cursor = page.nextCursor;
    }
    const flat = pages.flat();
    expect(pages.every((p) => p.length <= 1)).toBe(true);
    expect(flat).toEqual([A.id, B.id, C.id].sort().reverse());
  });

  it('the overview counts the whole platform, whatever the filter: the sum of every tenant', async () => {
    // Other suites write meanwhile: retry until two overviews around the full listing agree; the
    // last attempt asserts whatever it saw, so a real mismatch shows its diff.
    const ATTEMPTS = 20;
    for (let attempt = 1; ; attempt++) {
      const before = await withPlatform((tx) => overview(tx, asOf));
      const all = await listAll({ filter: 'all', limit: 100 });
      const after = await withPlatform((tx) => overview(tx, asOf));
      const sum = { total: 0, byState: zero(), drops24h: 0, unconfirmed: 0 };
      for (const i of all) {
        sum.total += i.accounts;
        sum.drops24h += i.drops24h;
        sum.unconfirmed += i.unconfirmed;
        for (const s of SESSION_STATES) sum.byState[s] = (sum.byState[s] ?? 0) + i.byState[s];
      }
      const stable = JSON.stringify(before) === JSON.stringify(after);
      if (attempt < ATTEMPTS && (!stable || JSON.stringify(sum) !== JSON.stringify(before))) {
        await sleep(250);
        continue;
      }
      expect(before).toEqual(sum);
      expect(before.total).toBe(Object.values(before.byState).reduce((x, y) => x + y, 0));
      expect(before.total).toBeGreaterThanOrEqual(8);
      expect(before.byState.taken_over).toBeGreaterThanOrEqual(1);
      expect(before.byState.blocked).toBeGreaterThanOrEqual(1);
      expect(before.unconfirmed).toBeGreaterThanOrEqual(1);
      expect(before.drops24h).toBeGreaterThanOrEqual(3);
      return;
    }
  });

  it('drops24h counts drops in (asOf - 24h, asOf] only', async () => {
    const later = new Date(T + 23 * HOUR); // window (T - 1 h, T + 23 h]: c2's drop, not c1's
    const c = await withPlatform((tx) => tenantAccounts(tx, C.id, { limit: 50 }, later));
    const drops = Object.fromEntries(c!.items.map((i) => [i.channelAccountId, i.drops24h]));
    expect(drops[ids.c1!]).toBe(0);
    expect(drops[ids.c2!]).toBe(1);
    const earlier = new Date(T - 90 * MIN); // before c2's drop, after c1's
    const e = await withPlatform((tx) => tenantAccounts(tx, C.id, { limit: 50 }, earlier));
    const before = Object.fromEntries(e!.items.map((i) => [i.channelAccountId, i.drops24h]));
    expect(before[ids.c1!]).toBe(1);
    expect(before[ids.c2!]).toBe(0);
  });

  it('lists one tenant’s active accounts in id order, paged; unknown tenant is undefined', async () => {
    const unknown = await withPlatform((tx) => tenantAccounts(tx, uuidv7(), { limit: 50 }, asOf));
    expect(unknown).toBeUndefined();
    const empty = await withPlatform((tx) => tenantAccounts(tx, D.id, { limit: 50 }, asOf));
    expect(empty).toEqual({
      tenant: { id: D.id, name: D.name, slug: D.slug, status: 'active' },
      items: [],
      nextCursor: null,
    });
    const seen: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await withPlatform((tx) =>
        tenantAccounts(tx, C.id, { limit: 2, ...(cursor === undefined ? {} : { cursor }) }, asOf),
      );
      expect(page!.items.length).toBeLessThanOrEqual(2);
      seen.push(...page!.items.map((i) => i.channelAccountId));
      if (page!.nextCursor === null) break;
      cursor = page!.nextCursor;
    }
    const active = [ids.c1!, ids.c2!, ids.c4!, ids.c5!, ids.c6!];
    expect(seen).toEqual([...active].sort());
    expect(seen).not.toContain(ids.c3);
    const one = await withPlatform((tx) => tenantAccounts(tx, C.id, { limit: 50 }, asOf));
    const c1 = one!.items.find((i) => i.channelAccountId === ids.c1)!;
    expect(c1).toMatchObject({
      kind: 'zalo_personal',
      sessionState: 'taken_over',
      statusReason: 'listener_closed',
      closeCode: 3000,
      unconfirmed: false,
      drops24h: 1,
    });
    const c2 = one!.items.find((i) => i.channelAccountId === ids.c2)!;
    expect(c2.unconfirmed).toBe(true);
    expect(c2.unconfirmed).toBe(isProbeUnconfirmed(c2, asOf));
    expect(Object.keys(c1).sort()).toEqual(
      [
        'channelAccountId',
        'closeCode',
        'drops24h',
        'kind',
        'lastEventAt',
        'lastProbeAt',
        'sessionState',
        'statusChangedAt',
        'statusReason',
        'unconfirmed',
      ].sort(),
    );
  });

  it('numbers match the tenant’s own health table (S2-12) at the same instant', async () => {
    for (const t of [A, B, C]) {
      const own = await ownHealth(t);
      const platform = await withPlatform((tx) => tenantAccounts(tx, t.id, { limit: 50 }, asOf));
      expect(platform!.items.map((i) => i.channelAccountId)).toEqual(own.items.map((i) => i.id));
      for (const mine of own.items) {
        const theirs = platform!.items.find((i) => i.channelAccountId === mine.id)!;
        expect(theirs.sessionState).toBe(mine.sessionState);
        expect(theirs.statusReason).toBe(mine.statusReason);
        expect(time(theirs.statusChangedAt)).toBe(time(mine.statusChangedAt));
        expect(time(theirs.lastProbeAt)).toBe(time(mine.lastProbeAt));
        expect(theirs.unconfirmed).toBe(mine.unconfirmed);
        expect(theirs.drops24h).toBe(mine.drops24h);
        if (mine.id === ids.b1) {
          // Advanced by 30 s (< 60 s): the platform keeps the previous instant, by design.
          expect(time(mine.lastEventAt)).toBe(Date.parse(ago(5 * MIN - 30_000)));
          expect(time(theirs.lastEventAt)).toBe(Date.parse(ago(5 * MIN)));
        } else {
          expect(time(theirs.lastEventAt)).toBe(time(mine.lastEventAt));
        }
        if (mine.id === ids.b2) {
          // Advanced by 2 minutes (>= 60 s): copied.
          expect(time(theirs.lastEventAt)).toBe(Date.parse(ago(8 * MIN)));
        }
      }
    }
  });
});
