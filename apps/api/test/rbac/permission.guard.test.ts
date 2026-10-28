// PermissionGuard (S1-08h) over HTTP on a real Nest server built by createApp (TenantMiddleware,
// SameOriginGuard, AuthGuard, PermissionGuard, ProblemFilter) with sessions, roles and the RBAC
// revision in the Compose Postgres and the permission cache in the Compose Redis. The probe routes
// read branches through scopedWhere, so the four permission cases of definition-of-done §5 are
// real: allowed, missing permission (403 PERMISSION_DENIED, handler never runs), out of scope and
// another tenant's record (the same 404 body). The tenant resolver is a host → tenant stub. No
// external service.
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import 'reflect-metadata';
import { Controller, type ExecutionContext, Get, Module, Param, Req } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { problemSchema } from '@spamkt/shared';
import { createLogger } from '@spamkt/logger';
import { and, eq } from 'drizzle-orm';
import type { Request } from 'express';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import { principalOf } from '../../src/modules/auth/auth.guard.js';
import { createSession } from '../../src/modules/auth/sessions.repository.js';
import { generateRefreshToken, signAccessToken } from '../../src/modules/auth/token.service.js';
import {
  PERMISSION_DENIED,
  PermissionGuard,
  permissionGrantOf,
  scopeAccessOf,
} from '../../src/modules/rbac/permission.guard.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { foundInScope, parseBranchFilter, scopedWhere } from '../../src/modules/rbac/scope-sql.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { Authenticated, RequirePermission } from '../../src/platform/security/route-access.js';
import { send as sendRaw } from '../support/http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const auth = config.auth!;
const HOST_A = 'perm-a.spa.localhost';
const HOST_B = 'perm-b.spa.localhost';
const hosts = new Map<string, string>();

const handled: string[] = [];
const BRANCHES = { branchId: branches.id };

@Controller('pg/branches')
@RequirePermission('shift.manage')
class ScopedBranchesController {
  /** Every branch in scope (a list uses the same predicate as the detail). */
  @Get()
  async list(@Req() req: Request) {
    handled.push('list');
    const access = scopeAccessOf(req, parseBranchFilter(req.query.branchIds));
    const rows = await withTenant(principalOf(req)!.tenantId, (tx) =>
      tx.select({ id: branches.id }).from(branches).where(scopedWhere(BRANCHES, access)),
    );
    const grant = permissionGrantOf(req);
    return { ids: rows.map((r) => r.id).sort(), grant, frozen: Object.isFrozen(grant?.scope) };
  }

  @Get(':id')
  async detail(@Req() req: Request, @Param('id') id: string) {
    handled.push('detail');
    const access = scopeAccessOf(req);
    const rows = await withTenant(principalOf(req)!.tenantId, (tx) =>
      tx
        .select({ id: branches.id })
        .from(branches)
        .where(scopedWhere(BRANCHES, access, eq(branches.id, id))),
    );
    return foundInScope(rows);
  }

  /** An override: authenticated only, so no scope is bound (scopeAccessOf refuses). */
  @Get('me/plain')
  @Authenticated()
  plain(@Req() req: Request) {
    handled.push('plain');
    return { grant: permissionGrantOf(req) ?? null };
  }
}

@Module({ controllers: [ScopedBranchesController] })
class PermissionProbeModule {}

const resolver = {
  resolve: async (req: IncomingMessage) => {
    const tenantId = hosts.get((req.headers.host ?? '').split(':', 1)[0]!);
    if (tenantId === undefined) throw new Error('unknown host in test');
    return tenantId;
  },
};

let app: NestExpressApplication;
let port = 0;
const send = (host: string, path: string, token?: string) =>
  sendRaw(port, 'GET', `${host}:${port}`, path, {
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });

/** An active user of `tenantId` with one live session; returns its id and access token. */
async function signedIn(tenantId: string) {
  const userId = uuidv7();
  const session = await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values({
      id: userId,
      tenantId,
      fullName: 'Nhân viên',
      email: `${userId}@spa.vn`,
      status: 'active',
    });
    return createSession(
      tx,
      { userId, refreshTokenDigest: generateRefreshToken().digest },
      { idleSeconds: auth.refreshIdleTtlSeconds, absoluteSeconds: auth.refreshAbsoluteTtlSeconds },
    );
  });
  const token = await signAccessToken(auth, { tid: tenantId, sub: userId, sid: session.sessionId });
  return { userId, token };
}

/** Tenant with branches b1 < b2, a role granting shift.manage at `branch`, Lan holding it at b1
 * and Mai holding nothing. */
async function rbacTenant(name: string) {
  const tenantId = await createTestTenant(name);
  const [b1, b2] = [uuidv7(), uuidv7()].sort() as [string, string];
  const role = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values([
      { id: b1, tenantId, name: `${name} CS1` },
      { id: b2, tenantId, name: `${name} CS2` },
    ]);
    await tx.insert(roles).values({ id: role, tenantId, name: 'Quản lý ca' });
    await tx
      .insert(rolePermissions)
      .values({ tenantId, roleId: role, permissionKey: 'shift.manage', scope: 'branch' });
  });
  const lan = await signedIn(tenantId);
  const mai = await signedIn(tenantId);
  await withTenant(tenantId, (tx) =>
    tx.insert(userBranchRoles).values({ tenantId, userId: lan.userId, branchId: b1, roleId: role }),
  );
  return { tenantId, b1, b2, role, lan, mai };
}

let A: Awaited<ReturnType<typeof rbacTenant>>;
let B: Awaited<ReturnType<typeof rbacTenant>>;
beforeAll(async () => {
  A = await rbacTenant('Spa perm A');
  B = await rbacTenant('Spa perm B');
  hosts.set(HOST_A, A.tenantId).set(HOST_B, B.tenantId);
  app = await createApp(config, createLogger('silent'), [PermissionProbeModule], {
    tenantResolver: resolver,
  });
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
});
afterEach(() => {
  vi.restoreAllMocks();
  handled.length = 0;
});
afterAll(async () => {
  await app?.close();
  await closeDatabase();
});

const json = (text: string) => JSON.parse(text) as Record<string, unknown>;

function expectDenied(reply: { status: number; text: string }) {
  expect(reply.status).toBe(403);
  expect(problemSchema.parse(json(reply.text))).toMatchObject({
    status: 403,
    code: PERMISSION_DENIED,
  });
  expect(handled).toEqual([]);
}

describe('PermissionGuard over HTTP', () => {
  it('serves a granted permission and hands the checked scope to the handler', async () => {
    const reply = await send(HOST_A, '/pg/branches', A.lan.token);
    expect(reply.status).toBe(200);
    expect(json(reply.text)).toEqual({
      ids: [A.b1],
      grant: {
        permission: 'shift.manage',
        userId: A.lan.userId,
        scope: { all: false, branchIds: [A.b1], assigned: false, own: false },
      },
      frozen: true,
    });
  });

  it('a missing functional permission is 403 PERMISSION_DENIED before the handler runs', async () => {
    expectDenied(await send(HOST_A, '/pg/branches', A.mai.token));
    expectDenied(await send(HOST_A, `/pg/branches/${A.b1}`, A.mai.token));
  });

  it('out of scope and another tenant are the same 404; in scope is served', async () => {
    expect((await send(HOST_A, `/pg/branches/${A.b1}`, A.lan.token)).status).toBe(200);
    const outside = await send(HOST_A, `/pg/branches/${A.b2}`, A.lan.token);
    const foreign = await send(HOST_A, `/pg/branches/${B.b1}`, A.lan.token);
    expect(outside.status).toBe(404);
    expect(json(outside.text)).toMatchObject({ code: 'NOT_FOUND' });
    expect(foreign.status).toBe(404);
    const withoutId = (text: string) => ({ ...json(text), requestId: undefined });
    expect(withoutId(foreign.text)).toEqual(withoutId(outside.text));
  });

  it('AuthGuard runs first: anonymous and wrong-tenant tokens are 401, never a permission lookup', async () => {
    const spy = vi.spyOn(PermissionGuard.prototype, 'canActivate');
    expect((await send(HOST_A, '/pg/branches')).status).toBe(401);
    expect((await send(HOST_B, '/pg/branches', A.lan.token)).status).toBe(401);
    expect(spy).not.toHaveBeenCalled();
    expect(handled).toEqual([]);
  });

  it('uses only the verified principal: identity parameters cannot change the subject', async () => {
    const reply = await sendRaw(
      port,
      'GET',
      `${HOST_A}:${port}`,
      `/pg/branches?userId=${A.lan.userId}&tenantId=${A.tenantId}`,
      {
        lines: [
          ['authorization', `Bearer ${A.mai.token}`],
          ['x-user-id', A.lan.userId],
        ],
      },
    );
    expectDenied(reply);
  });

  it('a committed permission change is observed by the very next request (cache never stale)', async () => {
    const tenant = await rbacTenant('Spa perm change');
    hosts.set('perm-c.spa.localhost', tenant.tenantId);
    const host = 'perm-c.spa.localhost';
    expect((await send(host, '/pg/branches', tenant.lan.token)).status).toBe(200);
    expect((await send(host, '/pg/branches', tenant.lan.token)).status).toBe(200); // cached now
    await withTenant(tenant.tenantId, (tx) =>
      tx
        .update(rolePermissions)
        .set({ scope: 'all' })
        .where(
          and(
            eq(rolePermissions.roleId, tenant.role),
            eq(rolePermissions.permissionKey, 'shift.manage'),
          ),
        ),
    );
    const widened = await send(host, '/pg/branches', tenant.lan.token);
    expect(json(widened.text).ids).toEqual([tenant.b1, tenant.b2]);
    await withTenant(tenant.tenantId, (tx) =>
      tx.delete(userBranchRoles).where(eq(userBranchRoles.userId, tenant.lan.userId)),
    );
    handled.length = 0;
    expectDenied(await send(host, '/pg/branches', tenant.lan.token));
  });

  it('binds a frozen scope; the UI branch filter only narrows and is checked at the boundary', async () => {
    const all = await send(HOST_A, '/pg/branches?branchIds=all', A.lan.token);
    expect(json(all.text).ids).toEqual([A.b1]);
    const both = await send(HOST_A, `/pg/branches?branchIds=${A.b1},${A.b2}`, A.lan.token);
    expect(json(both.text).ids).toEqual([A.b1]);
    const outside = await send(HOST_A, `/pg/branches?branchIds=${A.b2}`, A.lan.token);
    expect(json(outside.text).ids).toEqual([]);
    const bad = await send(HOST_A, '/pg/branches?branchIds=not-a-uuid', A.lan.token);
    expect(bad.status).toBe(400);
    expect(json(bad.text)).toMatchObject({ code: 'INVALID_BRANCH_FILTER' });
    expect(json(all.text).frozen).toBe(true);
  });

  it('routes of other modes pass untouched and bind no scope', async () => {
    const reply = await send(HOST_A, '/pg/branches/me/plain', A.mai.token);
    expect(reply.status).toBe(200);
    expect(json(reply.text)).toEqual({ grant: null });
    expect(() => scopeAccessOf({})).toThrow(TypeError);
  });
});

describe('PermissionGuard (unit)', () => {
  const reflector = new Reflector();
  const route = ScopedBranchesController.prototype.list;
  const contextOf = (req: object, handler: object = route, type = 'http') =>
    ({
      getType: () => type,
      getHandler: () => handler,
      getClass: () => ScopedBranchesController,
      switchToHttp: () => ({ getRequest: () => req }),
    }) as unknown as ExecutionContext;

  it('without a bound principal it denies and never loads permissions', async () => {
    const effectivePermissions = vi.fn();
    const guard = new PermissionGuard(reflector, { effectivePermissions });
    await expect(guard.canActivate(contextOf({}))).rejects.toMatchObject({
      code: PERMISSION_DENIED,
    });
    expect(await guard.canActivate(contextOf({}, route, 'rpc'))).toBe(false);
    expect(await guard.canActivate(contextOf({}, ScopedBranchesController.prototype.plain))).toBe(
      true,
    );
    expect(effectivePermissions).not.toHaveBeenCalled();
  });
});

describe('PermissionGuard: database failures never grant', () => {
  it('an unreachable database is a quiet 503 with Retry-After; any other error a 500', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const spy = vi
      .spyOn(PermissionsService.prototype, 'effectivePermissions')
      .mockRejectedValueOnce(refused)
      .mockRejectedValueOnce(new Error('bug'));
    const down = await send(HOST_A, '/pg/branches', A.lan.token);
    expect(down.status).toBe(503);
    expect(down.headers['retry-after']).toBe('5');
    expect(json(down.text)).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    const bug = await send(HOST_A, '/pg/branches', A.lan.token);
    expect(bug.status).toBe(500);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(handled).toEqual([]);
  });
});
