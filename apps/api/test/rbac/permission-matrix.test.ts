// S1-22 (brief §14 gate): endpoint x user x 4 cases, GENERATED from the routes the real Nest app
// mounts (reflection on @RequirePermission / @Authenticated / @Public via routeDeclarationOf). For
// every route and every fixture user the expected outcome is derived from the route's metadata,
// docs/plan/permissions.md §2 (parsed) and the user's assignments (§4):
//   401  no token, bad token, revoked session, disabled user (every non-public route)
//   403  the route's permission is not held at any scope (the id is a random uuid: the permission
//        check precedes any lookup)
//   2xx  permission held and the target inside the scope
//   404  permission held but the target outside the scope, or a record of the other tenant
// A mounted route without an entry in support/permission-specs.ts turns the suite red. Real server,
// Compose Postgres/Redis; no external service. PERMISSION_MATRIX_OUT=<file> writes the ledger.
import { writeFileSync } from 'node:fs';
import 'reflect-metadata';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { routeDeclarationOf } from '../../src/platform/security/route-access.js';
import { closeDatabase } from '../../src/platform/db/index.js';
import {
  addBranch,
  addRole,
  addStaff,
  type Actor,
  branchCovered,
  buildWorld,
  coverageOf,
  type Loc,
  parsePermissionsDoc,
  staffInScope,
  type TenantWorld,
  type World,
} from '../support/permission-world.js';
import {
  PUBLIC_SPECS,
  ROUTE_SPECS,
  type RouteSpec,
  type TargetRef,
} from '../support/permission-specs.js';
import {
  bindHost,
  codeOf,
  openSession,
  type Server,
  startServer,
} from '../support/session-http.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { type ControllerRoute, mountedRoutes } from '../support/routes.js';

const matrix = parsePermissionsDoc();
const reflector = new Reflector();
const LOCS: readonly Loc[] = ['q1', 'q3', 'chain'];

interface Row {
  readonly verb: string;
  readonly route: string;
  readonly access: string;
  readonly permission?: string;
  readonly httpCode: number;
  readonly r: ControllerRoute;
}

/** Every route the test's own server mounts, with its declared access read from the metadata. */
function discover(app: Server['app']): Row[] {
  return mountedRoutes(app).routes.map((r) => {
    const d = routeDeclarationOf(reflector, [r.handler, r.controller]);
    const access = d === undefined ? 'undeclared' : typeof d === 'string' ? d : d.mode;
    const fallback = r.verb === 'POST' ? 201 : 200;
    const code = Reflect.getMetadata(HTTP_CODE_METADATA, r.handler) as number | undefined;
    return {
      verb: r.verb,
      route: r.route,
      access,
      permission: typeof d === 'object' ? d.permission : undefined,
      httpCode: code ?? fallback,
      r,
    };
  });
}

/** Route keys the tenant surface must cover: everything but the Super Admin surface. */
export function missingSpecs(rows: readonly Pick<Row, 'route' | 'access'>[]): string[] {
  return rows
    .filter((r) => r.access !== 'platform' && r.access !== 'platform-entry')
    .filter((r) => (r.access === 'public' ? !(r.route in PUBLIC_SPECS) : !(r.route in ROUTE_SPECS)))
    .map((r) => r.route);
}

// One server for discovery and for the requests; closed in afterAll (the shared pool with it).
const server: Server = await startServer();
const rows = discover(server.app);
const tenantRows = rows.filter((r) => r.access !== 'platform' && r.access !== 'platform-entry');
// Rows that have a spec; a row without one is reported by the coverage test, not thrown at collect.
const publicRows = tenantRows.filter((r) => r.access === 'public' && r.route in PUBLIC_SPECS);
const guardedRows = tenantRows.filter((r) => r.access !== 'public' && r.route in ROUTE_SPECS);

let world: World;
const ledger: Record<string, unknown>[] = [];

interface Out {
  status: number;
  code: string;
}

async function call(
  row: Row,
  tenant: TenantWorld,
  token: string | undefined,
  target: TargetRef | undefined,
  body: unknown,
): Promise<Out> {
  const path = row.r.path
    .replace(':sessionId', target?.sessionId ?? uuidv7())
    .replace(':id', target?.id ?? uuidv7());
  const reply = await send(server.port, row.verb, `${tenant.host}:${server.port}`, path, {
    body: body === undefined ? null : JSON.stringify(body),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
  return { status: reply.status, code: reply.status >= 400 ? codeOf(reply).slice(4) : '' };
}

const actorToken = async (tenant: TenantWorld, actor: Actor) =>
  (await openSession(tenant.tenantId, actor.userId)).token;

/** A fresh target of `kind` in `tenant` for `actor` at `loc`. */
async function makeTarget(
  spec: RouteSpec,
  tenant: TenantWorld,
  actor: Actor,
  loc: Loc,
  foreignSession = false,
): Promise<TargetRef | undefined> {
  switch (spec.kind) {
    case 'none':
      return undefined;
    case 'user':
      return { id: await addStaff(tenant, [{ loc, role: 'sale' }], spec.targetStatus), loc };
    case 'userSession': {
      const id = await addStaff(tenant, [{ loc, role: 'sale' }]);
      return { id, sessionId: (await openSession(tenant.tenantId, id)).sid, loc };
    }
    case 'branch':
      if (spec.fresh) return { id: await addBranch(tenant), loc: 'chain' };
      return { id: loc === 'q3' ? tenant.q3 : tenant.q1, loc };
    case 'role':
      return { id: await addRole(tenant), loc: 'chain' };
    case 'mySession': {
      const owner = foreignSession
        ? await addStaff(tenant, [{ loc: 'chain', role: 'sale' }])
        : actor.userId;
      return { id: (await openSession(tenant.tenantId, owner)).sid, loc: 'chain' };
    }
  }
}

/** Expected result of `actor` on `row` against a target at `loc` (undefined target for `none`). */
function expectation(row: Row, spec: RouteSpec, actor: Actor, loc: Loc, tenant: TenantWorld) {
  const ok = spec.ok ?? row.httpCode;
  const okCode = spec.okCode ?? '';
  if (row.access === 'permission') {
    const c = coverageOf(matrix, tenant, actor, row.permission!);
    if (!c.holds) return { status: 403, code: 'PERMISSION_DENIED' };
    if (spec.kind === 'none') return { status: ok, code: okCode };
    const inScope = spec.kind === 'role' || staffInScope(c, tenant, loc);
    return inScope ? { status: ok, code: okCode } : { status: 404, code: 'NOT_FOUND' };
  }
  if (spec.kind === 'branch' && !spec.fresh) {
    const id = loc === 'q3' ? tenant.q3 : tenant.q1;
    return branchCovered(tenant, actor, id)
      ? { status: ok, code: okCode }
      : { status: 404, code: 'NOT_FOUND' };
  }
  return { status: ok, code: okCode };
}

const label = (o: Out) => `${o.status}${o.code === '' ? '' : ` ${o.code}`}`;

/** Records one cell; a deviation is appended to `bad` (asserted once per `it`, all listed). */
function check(
  bad: string[],
  route: string,
  who: string,
  caseName: string,
  expected: { status: number; code: string },
  actual: Out,
) {
  ledger.push({ route, who, case: caseName, expected: label(expected), actual: label(actual) });
  if (label(actual) !== label(expected))
    bad.push(`${route} ${who} ${caseName}: expected ${label(expected)}, got ${label(actual)}`);
}

const locsOf = (spec: RouteSpec): readonly Loc[] =>
  spec.kind === 'user' || spec.kind === 'userSession'
    ? LOCS
    : spec.kind === 'branch' && !spec.fresh
      ? ['q1', 'q3']
      : ['chain'];

/** The 403 / 2xx / 404-scope cases of every actor of `w` on `row`; returns the deviations. */
async function actorCases(row: Row, spec: RouteSpec, w: World): Promise<string[]> {
  const bad: string[] = [];
  for (const actor of w.actors) {
    for (const loc of locsOf(spec)) {
      const token = await actorToken(w.a, actor);
      const want = expectation(row, spec, actor, loc, w.a);
      // A user without the permission must be refused before any lookup: random id.
      const target = want.status === 403 ? undefined : await makeTarget(spec, w.a, actor, loc);
      const body = spec.body?.({ world: w, tenant: w.a, actor, target });
      const out = await call(row, w.a, token, target, body);
      if (out.status === (spec.ok ?? row.httpCode))
        spec.settle?.({ world: w, tenant: w.a, actor, target }, body);
      check(
        bad,
        row.route,
        `${actor.key}@${loc}`,
        want.status === 404 ? '404 scope' : String(want.status),
        want,
        out,
      );
    }
  }
  return bad;
}

beforeAll(async () => {
  world = await buildWorld(bindHost);
}, 120_000);
afterAll(async () => {
  if (process.env.PERMISSION_MATRIX_OUT) {
    writeFileSync(process.env.PERMISSION_MATRIX_OUT, JSON.stringify(ledger, null, 1));
  }
  await server.app.close();
  await closeDatabase();
});

describe('route coverage of the matrix', () => {
  it('every tenant-surface route mounted by createApp has an entry (a new route turns this red)', () => {
    expect(tenantRows.length).toBeGreaterThan(40);
    expect(missingSpecs(tenantRows)).toEqual([]);
  });

  it('every permission a route requires is in the permissions.md table', () => {
    const unknown = tenantRows
      .filter((r) => r.permission !== undefined && !(r.permission in matrix))
      .map((r) => `${r.route}: ${r.permission}`);
    expect(unknown).toEqual([]);
  });

  it('no entry is stale: every entry names a mounted route, and every route is declared', () => {
    const mounted = new Set(tenantRows.map((r) => r.route));
    expect(Object.keys({ ...ROUTE_SPECS, ...PUBLIC_SPECS }).filter((k) => !mounted.has(k))).toEqual(
      [],
    );
    expect(rows.filter((r) => r.access === 'undeclared').map((r) => r.route)).toEqual([]);
  });

  it('a route without an entry is reported (negative proof)', () => {
    const fake = [{ route: 'GET /brand-new', access: 'permission' }];
    expect(missingSpecs(fake)).toEqual(['GET /brand-new']);
    expect(missingSpecs([{ route: 'POST /platform/x', access: 'platform' }])).toEqual([]);
  });
});

describe.each(publicRows)('public $route', (row) => {
  it('serves the anonymous caller (never 401/403/404 from the gate)', async () => {
    const spec = PUBLIC_SPECS[row.route]!;
    const out = await call(
      row,
      world.a,
      undefined,
      undefined,
      spec.body === undefined ? undefined : spec.body,
    );
    ledger.push({
      route: row.route,
      who: 'anonymous',
      case: 'public',
      expected: String(spec.status),
      actual: label(out),
    });
    expect(out.status).toBe(spec.status);
  });
});

describe.each(guardedRows)('$access $route', (row) => {
  const spec = ROUTE_SPECS[row.route]!;
  const bodyOf = (actor: Actor, tenant: TenantWorld, target?: TargetRef) =>
    spec.body?.({ world, tenant, actor, target });

  it('401: no token, bad token, revoked session, disabled user', async () => {
    const dead = [
      ['no token', undefined],
      ['bad token', 'not.a.jwt'],
      ['revoked session', world.dead.revoked],
      ['disabled user', world.dead.disabled],
    ] as const;
    const bad: string[] = [];
    for (const [name, token] of dead) {
      const out = await call(row, world.a, token, undefined, undefined);
      check(bad, row.route, name, '401', { status: 401, code: 'AUTH_UNAUTHENTICATED' }, out);
    }
    expect(bad).toEqual([]);
  });

  it('403 / 2xx / 404 for every fixture user (derived from permissions.md)', async () => {
    expect(await actorCases(row, spec, world)).toEqual([]);
  });

  if (spec.kind === 'mySession') {
    it("404: another user's session of the same tenant", async () => {
      const bad: string[] = [];
      for (const actor of world.actors) {
        const target = await makeTarget(spec, world.a, actor, 'chain', true);
        const out = await call(row, world.a, await actorToken(world.a, actor), target, undefined);
        check(bad, row.route, actor.key, '404 other user', { status: 404, code: 'NOT_FOUND' }, out);
      }
      expect(bad).toEqual([]);
    });
  }

  if (spec.kind !== 'none' || spec.foreignBody !== undefined) {
    it('404: a record of the other tenant, for every user who passes the permission gate', async () => {
      const bad: string[] = [];
      for (const actor of world.actors) {
        const gate =
          row.access !== 'permission' || coverageOf(matrix, world.a, actor, row.permission!).holds;
        if (!gate) continue;
        const target = await makeTarget(spec, world.b, actor, 'q1', spec.kind === 'mySession');
        const body =
          spec.foreignBody === undefined
            ? bodyOf(actor, world.b, target)
            : spec.foreignBody({ world, tenant: world.a, actor, target, foreign: world.b });
        const out = await call(row, world.a, await actorToken(world.a, actor), target, body);
        check(
          bad,
          row.route,
          actor.key,
          '404 other tenant',
          { status: 404, code: 'NOT_FOUND' },
          out,
        );
      }
      expect(bad).toEqual([]);
    });
  }
});

describe('negative proof: widening a default role cell turns the matrix red', () => {
  it('a Sale who gained tenant.settings (all) is reported by the same per-actor check', async () => {
    const scratch = await buildWorld(bindHost);
    const ledgerMark = ledger.length;
    const route = tenantRows.find((r) => r.route === 'PATCH /tenant')!;
    const spec = ROUTE_SPECS[route.route]!;
    // The world as built conforms to the table...
    expect(await actorCases(route, spec, scratch)).toEqual([]);
    // ...until a careless migration or seed widens one cell, written as the schema owner.
    await asOwnerTenant(scratch.a.tenantId, (client) =>
      client.query(
        `INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES ($1, $2, 'tenant.settings', 'all')`,
        [scratch.a.tenantId, scratch.a.roleIds.sale],
      ),
    );
    const bad = await actorCases(route, spec, scratch);
    ledger.length = ledgerMark; // the deliberate deviation is not part of the gate ledger
    expect(bad.length).toBeGreaterThan(0);
    // Exactly the holders of the widened role: the Sale and the multi-branch user (Sale at Q.3).
    expect(bad.map((l) => l.split(' ').slice(2, 3).join())).toEqual(['sale@chain', 'multi@chain']);
    expect(bad.every((l) => l.includes('expected 403 PERMISSION_DENIED, got 200'))).toBe(true);
  });
});
