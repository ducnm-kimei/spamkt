// S1-22c (brief §14 gate): tenant isolation over HTTP, GENERATED from the routes the real app mounts
// (same discovery and specs as permission-matrix.test.ts). Tenant A has every fixture user; tenant B
// is a second fully provisioned tenant. For every route and every A user:
//   - no list or singleton response of A contains an id or a name of B;
//   - a B record (path id or body id) is never served: 403 (permission) or 404, and it never
//     changes: a fingerprint of B's tables is identical before and after each call;
//   - a token of A presented on B's host (and one of B on A's host) is 401 on every non-public route.
// Real server, Compose Postgres/Redis; no external service.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { channelAccounts } from '../../src/db/schema/index.js';
import { CHANNEL_ACCOUNT_COLUMNS } from '../../src/modules/channel/channel-account.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import {
  actorToken,
  callRoute,
  discover,
  isTenantRow,
  makeTarget,
} from '../support/permission-driver.js';
import { ROUTE_SPECS } from '../support/permission-specs.js';
import { addChannelAccount, buildWorld, type World } from '../support/permission-world.js';
import { bindHost, openSession, type Server, startServer } from '../support/session-http.js';

const server: Server = await startServer();
const rows = discover(server.app).filter(isTenantRow);
const guarded = rows.filter((r) => r.access !== 'public' && r.route in ROUTE_SPECS);
const lists = guarded.filter((r) => r.verb === 'GET' && !r.r.path.includes(':'));
const byId = guarded.filter((r) => ROUTE_SPECS[r.route]!.kind !== 'none');
const withForeignBody = guarded.filter(
  (r) => ROUTE_SPECS[r.route]!.kind === 'none' && ROUTE_SPECS[r.route]!.foreignBody !== undefined,
);

let world: World;
let foreign: string[] = [];
const ledger: Record<string, unknown>[] = [];

const TABLES = [
  'users',
  'user_credentials',
  'roles',
  'role_permissions',
  'user_branch_roles',
  'branches',
  'channel_accounts',
  'user_sessions',
  'push_subscriptions',
  'refresh_tokens',
  'audit_logs',
  'outbox_events',
  'tenants',
] as const;

/** A fingerprint of every B table the surface can write, read as B under RLS. */
async function fingerprint(tenantId: string): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const parts: string[] = [];
    for (const table of TABLES) {
      if (table === 'channel_accounts') {
        // Column grants exclude encrypted credentials; never fingerprint a whole account row.
        const rows = await tx
          .select(CHANNEL_ACCOUNT_COLUMNS)
          .from(channelAccounts)
          .orderBy(channelAccounts.id);
        parts.push(`${table}=${JSON.stringify(rows)}`);
        continue;
      }
      const r = await tx.execute(
        sql.raw(
          `SELECT count(*)::text || ':' || coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS f FROM ${table} t`,
        ),
      );
      parts.push(`${table}=${(r.rows[0] as { f: string }).f}`);
    }
    return parts.join(';');
  });
}

/** Ids and names of tenant B that must never reach A. */
async function foreignMarkers(tenantId: string, name: string): Promise<string[]> {
  return withTenant(tenantId, async (tx) => {
    const ids = new Set<string>([tenantId]);
    for (const table of [
      'users',
      'roles',
      'branches',
      'user_sessions',
      'channel_accounts',
    ] as const) {
      const r = await tx.execute(sql.raw(`SELECT id FROM ${table}`));
      for (const row of r.rows as { id: string }[]) ids.add(row.id);
    }
    const names = await tx.execute(
      sql.raw(`SELECT name FROM branches UNION SELECT name FROM roles`),
    );
    for (const row of names.rows as { name: string }[]) if (/ b$/.test(row.name)) ids.add(row.name);
    ids.add(name);
    return [...ids];
  });
}

beforeAll(async () => {
  world = await buildWorld(bindHost);
  await addChannelAccount(world.b);
  foreign = await foreignMarkers(world.b.tenantId, 'Spa b');
}, 120_000);

afterAll(async () => {
  await server.app.close();
  await closeDatabase();
});

describe('route coverage of the isolation suite', () => {
  it('walks every guarded route, with lists and by-id routes among them', () => {
    expect(guarded.length).toBeGreaterThan(30);
    expect(lists.length).toBeGreaterThanOrEqual(8);
    expect(byId.length).toBeGreaterThan(15);
    expect(foreign.length).toBeGreaterThan(5);
  });
});

describe('lists and singletons of A never carry data of B', () => {
  it.each(lists)('$route', async (row) => {
    const bad: string[] = [];
    for (const actor of world.actors) {
      const out = await callRoute(
        server,
        row,
        world.a.host,
        await actorToken(world.a, actor),
        undefined,
        undefined,
      );
      ledger.push({ route: row.route, who: actor.key, case: 'no data of B', status: out.status });
      for (const marker of foreign) {
        if (out.text.includes(marker))
          bad.push(`${row.route} ${actor.key}: response contains "${marker}" of tenant B`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('records of B are neither served nor changed through A', () => {
  it.each(byId)('$route', async (row) => {
    const spec = ROUTE_SPECS[row.route]!;
    const bad: string[] = [];
    for (const actor of world.actors) {
      const target = await makeTarget(
        spec,
        world.b,
        actor,
        'q1',
        spec.kind === 'mySession' || spec.kind === 'pushSubscription',
      );
      const body = spec.body?.({ world, tenant: world.b, actor, target });
      const before = await fingerprint(world.b.tenantId);
      const out = await callRoute(
        server,
        row,
        world.a.host,
        await actorToken(world.a, actor),
        target,
        body,
      );
      const after = await fingerprint(world.b.tenantId);
      ledger.push({ route: row.route, who: actor.key, case: 'B record', status: out.status });
      if (out.status !== 403 && out.status !== 404)
        bad.push(`${row.route} ${actor.key}: B record answered ${out.status} ${out.code}`);
      if (before !== after) bad.push(`${row.route} ${actor.key}: tenant B changed`);
      for (const marker of foreign)
        if (out.text.includes(marker))
          bad.push(`${row.route} ${actor.key}: reply carries "${marker}"`);
    }
    expect(bad).toEqual([]);
  });

  it.each(withForeignBody)('$route (ids of B in the body)', async (row) => {
    const spec = ROUTE_SPECS[row.route]!;
    const bad: string[] = [];
    for (const actor of world.actors) {
      const body = spec.foreignBody!({
        world,
        tenant: world.a,
        actor,
        target: undefined,
        foreign: world.b,
      });
      const before = await fingerprint(world.b.tenantId);
      const out = await callRoute(
        server,
        row,
        world.a.host,
        await actorToken(world.a, actor),
        undefined,
        body,
      );
      const after = await fingerprint(world.b.tenantId);
      ledger.push({ route: row.route, who: actor.key, case: 'B ids in body', status: out.status });
      if (out.status !== 403 && out.status !== 404)
        bad.push(`${row.route} ${actor.key}: B ids in the body answered ${out.status} ${out.code}`);
      if (before !== after) bad.push(`${row.route} ${actor.key}: tenant B changed`);
    }
    expect(bad).toEqual([]);
  });

  it('PUT /users/:id/branch-roles with a role and a branch of B on a staff of A is 404 (403 without user.manage)', async () => {
    const row = guarded.find((r) => r.route === 'PUT /users/:id/branch-roles')!;
    const bad: string[] = [];
    for (const actor of world.actors) {
      const target = await makeTarget(ROUTE_SPECS[row.route]!, world.a, actor, 'q1');
      for (const assignments of [
        [{ branchId: world.b.q1, roleId: world.a.roleIds.sale }],
        [{ branchId: world.a.q1, roleId: world.b.roleIds.sale }],
        [{ branchId: null, roleId: world.b.roleIds.owner }],
      ]) {
        const out = await callRoute(
          server,
          row,
          world.a.host,
          await actorToken(world.a, actor),
          target,
          { assignments },
        );
        if (out.status !== 403 && out.status !== 404)
          bad.push(`${actor.key}: ${out.status} ${out.code} for ${JSON.stringify(assignments)}`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('a token is only valid on the host of its own tenant', () => {
  it.each(guarded)('$route: token of A on host B, token of B on host A are 401', async (row) => {
    const bad: string[] = [];
    for (const actor of world.actors) {
      const tokenA = await actorToken(world.a, actor);
      const onB = await callRoute(server, row, world.b.host, tokenA, undefined, undefined);
      ledger.push({
        route: row.route,
        who: actor.key,
        case: 'token A on host B',
        status: onB.status,
      });
      if (onB.status !== 401)
        bad.push(`${row.route} ${actor.key}: token A on host B -> ${onB.status}`);
    }
    // One user of B (its owner is not in the fixture: any signed-in B user does).
    const bUser = (await openSession(world.b.tenantId, await anyUserOf(world.b.tenantId))).token;
    const onA = await callRoute(server, row, world.a.host, bUser, undefined, undefined);
    ledger.push({ route: row.route, who: 'B user', case: 'token B on host A', status: onA.status });
    if (onA.status !== 401) bad.push(`${row.route}: token B on host A -> ${onA.status}`);
    expect(bad).toEqual([]);
  });
});

async function anyUserOf(tenantId: string): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const r = await tx.execute(sql`SELECT id FROM users LIMIT 1`);
    return (r.rows[0] as { id: string }).id;
  });
}

describe('negative proof: the detectors report a leak and a change', () => {
  it('the fingerprint of B changes when B changes, and a B marker in a reply is found', async () => {
    const before = await fingerprint(world.b.tenantId);
    await withTenant(world.b.tenantId, (tx) =>
      tx.execute(sql`UPDATE branches SET name = name || ' x' WHERE id = ${world.b.q1}`),
    );
    expect(await fingerprint(world.b.tenantId)).not.toBe(before);
    expect(foreign.includes(world.b.q1)).toBe(true);
    expect(`{"branchId":"${world.b.q1}"}`.includes(foreign.find((m) => m === world.b.q1)!)).toBe(
      true,
    );
  });
});
