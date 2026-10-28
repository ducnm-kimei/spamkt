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
import { createLogger, LOG } from '@spamkt/logger';
import { and, eq } from 'drizzle-orm';
import type { Request } from 'express';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  createOpenApiDocument,
  permissionResponses,
  withPipelineResponses,
} from '../../src/platform/openapi/document.js';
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
    const access = scopeAccessOf(req, 'shift.manage', parseBranchFilter(req.query));
    const rows = await withTenant(principalOf(req)!.tenantId, (tx) =>
      tx.select({ id: branches.id }).from(branches).where(scopedWhere(BRANCHES, access)),
    );
    const grant = permissionGrantOf(req);
    return { ids: rows.map((r) => r.id).sort(), grant, frozen: Object.isFrozen(grant?.scope) };
  }

  @Get(':id')
  async detail(@Req() req: Request, @Param('id') id: string) {
    handled.push('detail');
    const access = scopeAccessOf(req, 'shift.manage');
    const rows = await withTenant(principalOf(req)!.tenantId, (tx) =>
      tx
        .select({ id: branches.id })
        .from(branches)
        .where(scopedWhere(BRANCHES, access, eq(branches.id, id))),
    );
    return foundInScope(rows);
  }

  /** Tries to replace the checked scope by a wider one: every object is frozen. */
  @Get('me/tamper')
  tamper(@Req() req: Request) {
    const all = { all: true, branchIds: [], assigned: false, own: false };
    const blocked = (change: () => void) => {
      try {
        change();
        return false;
      } catch (error) {
        return error instanceof TypeError;
      }
    };
    const grant = permissionGrantOf(req)!;
    const access = scopeAccessOf(req, 'shift.manage');
    return {
      grant: blocked(() => Object.assign(grant, { scope: all })),
      access: blocked(() => Object.assign(access, { scope: all })),
      scope: blocked(() => (grant.scope.branchIds as string[]).push(uuidv7())),
    };
  }

  /** Checked shift.manage (class level) but asks for another permission's scope: a 500. */
  @Get('me/mismatch')
  mismatch(@Req() req: Request) {
    handled.push('mismatch');
    return scopeAccessOf(req, 'customer.export');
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
const logs: string[] = [];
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
  const logger = createLogger('info', { write: (line: string) => void logs.push(line) });
  app = await createApp(config, logger, [PermissionProbeModule], {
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
    for (const query of ['branchIds=not-a-uuid', `branchIds[]=${A.b1}`, `branchIds[0]=${A.b1}`]) {
      const bad = await send(HOST_A, `/pg/branches?${query}`, A.lan.token);
      expect(bad.status, query).toBe(400);
      expect(json(bad.text)).toMatchObject({ code: 'INVALID_BRANCH_FILTER' });
    }
    expect(json(all.text).frozen).toBe(true);
  });

  it('routes of other modes pass untouched and bind no scope', async () => {
    const reply = await send(HOST_A, '/pg/branches/me/plain', A.mai.token);
    expect(reply.status).toBe(200);
    expect(json(reply.text)).toEqual({ grant: null });
    expect(() => scopeAccessOf({}, 'shift.manage')).toThrow(TypeError);
  });

  it('the bound grant and the access handed out are frozen: a handler cannot widen its scope', async () => {
    const reply = await send(HOST_A, '/pg/branches/me/tamper', A.lan.token);
    expect(json(reply.text)).toEqual({ grant: true, access: true, scope: true });
  });

  it('a repository asking for another permission than the route checked is a 500', async () => {
    const reply = await send(HOST_A, '/pg/branches/me/mismatch', A.lan.token);
    expect(reply.status).toBe(500);
    expect(handled).toEqual(['mismatch']);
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

  it('without a bound principal it fails loudly (a 500, not a 403) and never loads permissions', async () => {
    const effectivePermissions = vi.fn();
    const guard = new PermissionGuard(reflector, { effectivePermissions });
    const error = await guard.canActivate(contextOf({})).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toHaveProperty('code');
    expect(await guard.canActivate(contextOf({}, route, 'rpc'))).toBe(false);
    expect(await guard.canActivate(contextOf({}, ScopedBranchesController.prototype.plain))).toBe(
      true,
    );
    expect(effectivePermissions).not.toHaveBeenCalled();
  });
});

describe('PermissionGuard: database failures never grant', () => {
  it('an unreachable database is a quiet 503 with Retry-After, warned once a minute; any other error a 500', async () => {
    logs.length = 0;
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const timeout = Object.assign(new Error('canceling statement'), { code: '57014' });
    const spy = vi
      .spyOn(PermissionsService.prototype, 'effectivePermissions')
      .mockRejectedValueOnce(refused)
      .mockRejectedValueOnce(timeout)
      .mockRejectedValueOnce(new Error('bug'));
    const down = await send(HOST_A, '/pg/branches', A.lan.token);
    expect(down.status).toBe(503);
    expect(down.headers['retry-after']).toBe('5');
    expect(json(down.text)).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect((await send(HOST_A, '/pg/branches', A.lan.token)).status).toBe(503);
    const bug = await send(HOST_A, '/pg/branches', A.lan.token);
    expect(bug.status).toBe(500);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(handled).toEqual([]);
    const warns = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.msg === LOG.permissionCheckDegraded);
    expect(warns).toEqual([
      expect.objectContaining({ code: 'PERMISSION_CHECK_UNAVAILABLE', count: 1 }),
    ]);
    const text = logs.join('\n');
    expect(text).not.toContain(A.lan.userId);
    expect(text).not.toContain(A.lan.token.split('.')[2]!);
  });
});

describe('OpenAPI of permission routes', () => {
  it('bearer, 401 and a 403 naming the permission; overrides keep their own mode only', async () => {
    const doc = await createOpenApiDocument([PermissionProbeModule]);
    const list = doc.paths['/pg/branches']!.get!;
    expect(list.security).toEqual([{ bearer: [] }]);
    expect(list).toMatchObject({ 'x-route-access': 'permission', 'x-permission': 'shift.manage' });
    expect(list.responses['401']).toBeDefined();
    expect(list.responses['403']).toMatchObject({
      description: permissionResponses('shift.manage')[403]!.description,
    });
    const plain = doc.paths['/pg/branches/me/plain']!.get!;
    expect(plain).toHaveProperty('x-route-access', 'authenticated');
    expect(plain).not.toHaveProperty('x-permission');
    expect(plain.responses['403']).toBeUndefined();
  });

  it('a permission operation without x-permission fails the build', () => {
    const doc = {
      openapi: '3.0.0',
      info: { title: 't', version: '0' },
      paths: { '/x': { get: { responses: {}, 'x-route-access': 'permission' } } },
    };
    expect(() => withPipelineResponses(doc as never)).toThrow(TypeError);
  });
});
