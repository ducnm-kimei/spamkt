// GET /api/me (S1-08i) over HTTP on a real Nest server built by createApp (TenantMiddleware,
// SameOriginGuard, AuthGuard, PermissionGuard, ProblemFilter) with users, sessions, roles and the
// RBAC revision in the Compose Postgres and the permission cache in the Compose Redis. The tenant
// resolver is a host → tenant stub. No external service.
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import 'reflect-metadata';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createLogger } from '@spamkt/logger';
import { maskPhone, type MeResponse, meResponseSchema, problemSchema } from '@spamkt/shared';
import { and, eq } from 'drizzle-orm';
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
import { createSession, revokeSession } from '../../src/modules/auth/sessions.repository.js';
import { generateRefreshToken, signAccessToken } from '../../src/modules/auth/token.service.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, DbAccessError, withTenant } from '../../src/platform/db/index.js';
import { send as sendRaw } from '../support/http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const auth = config.auth!;
const hosts = new Map<string, string>();
const resolver = {
  resolve: async (req: IncomingMessage) => {
    const tenantId = hosts.get((req.headers.host ?? '').split(':', 1)[0]!);
    if (tenantId === undefined) throw new Error('unknown host in test');
    return tenantId;
  },
};

let app: NestExpressApplication;
let port = 0;
const get = (host: string, path: string, token?: string, lines: [string, string][] = []) =>
  sendRaw(port, 'GET', `${host}:${port}`, path, {
    lines: [
      ...(token === undefined ? [] : [['authorization', `Bearer ${token}`] as const]),
      ...lines,
    ],
  });
const json = (text: string) => JSON.parse(text) as Record<string, unknown>;
const me = async (host: string, token: string): Promise<MeResponse> => {
  const reply = await get(host, '/me', token);
  expect(reply.status, reply.text).toBe(200);
  return meResponseSchema.parse(json(reply.text));
};

const PHONE = '+84912345678';
let phoneSeq = 0;

/** An active user of `tenantId` with one live session (a fresh phone each). */
async function signedIn(tenantId: string, fullName: string) {
  const userId = uuidv7();
  const phone = `+849${String(10000000 + ++phoneSeq).slice(-8)}`;
  const session = await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values({
      id: userId,
      tenantId,
      fullName,
      phoneE164: phoneSeq === 1 ? PHONE : phone,
      email: `${userId}@spa.vn`,
      status: 'active',
    });
    return createSession(
      tx,
      { userId, refreshTokenDigest: generateRefreshToken().digest },
      { idleSeconds: auth.refreshIdleTtlSeconds, absoluteSeconds: auth.refreshAbsoluteTtlSeconds },
    );
  });
  const subject = { tid: tenantId, sub: userId, sid: session.sessionId };
  return { userId, sid: session.sessionId, token: await signAccessToken(auth, subject) };
}

/** Branches b1 < b2 active and bx archived; role `shift` grants shift.manage at branch and
 * chat.view at assigned, role `chain` appointment.view at own. Lan holds shift at b1 and bx and
 * chain chain-wide; Mai holds shift at b2 only; Hoa holds nothing. */
async function meTenant(name: string, host: string) {
  const tenantId = await createTestTenant(name);
  hosts.set(host, tenantId);
  const [b1, b2, bx] = [uuidv7(), uuidv7(), uuidv7()].sort() as [string, string, string];
  const [shift, chain] = [uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values([
      { id: b1, tenantId, name: 'CS Bình Thạnh' },
      { id: b2, tenantId, name: 'CS Quận 1' },
      { id: bx, tenantId, name: 'CS cũ', status: 'archived', archivedAt: new Date() },
    ]);
    await tx.insert(roles).values([
      { id: shift, tenantId, name: 'Quản lý ca' },
      { id: chain, tenantId, name: 'Lịch hẹn' },
    ]);
    await tx.insert(rolePermissions).values([
      { tenantId, roleId: shift, permissionKey: 'shift.manage', scope: 'branch' },
      { tenantId, roleId: shift, permissionKey: 'chat.view', scope: 'assigned' },
      { tenantId, roleId: chain, permissionKey: 'appointment.view', scope: 'own' },
    ]);
  });
  const lan = await signedIn(tenantId, 'Lan');
  const mai = await signedIn(tenantId, 'Mai');
  const hoa = await signedIn(tenantId, 'Hoa');
  await withTenant(tenantId, (tx) =>
    tx.insert(userBranchRoles).values([
      { tenantId, userId: lan.userId, branchId: b1, roleId: shift },
      { tenantId, userId: lan.userId, branchId: bx, roleId: shift },
      { tenantId, userId: lan.userId, branchId: null, roleId: chain },
      { tenantId, userId: mai.userId, branchId: b2, roleId: shift },
    ]),
  );
  return { tenantId, host, b1, b2, bx, shift, chain, lan, mai, hoa };
}

let A: Awaited<ReturnType<typeof meTenant>>;
let B: Awaited<ReturnType<typeof meTenant>>;
beforeAll(async () => {
  A = await meTenant('Spa me A', 'me-a.spa.localhost');
  B = await meTenant('Spa me B', 'me-b.spa.localhost');
  app = await createApp(config, createLogger('error'), [], { tenantResolver: resolver });
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await app?.close();
  await closeDatabase();
});

function expectUnauthenticated(
  reply: { status: number; text: string },
  code = 'AUTH_UNAUTHENTICATED',
) {
  expect(reply.status).toBe(401);
  expect(problemSchema.parse(json(reply.text))).toMatchObject({ status: 401, code });
}

describe('GET /api/me', () => {
  it("returns the token owner's safe profile, eligible memberships and permission unions", async () => {
    const reply = await get(A.host, '/me', A.lan.token);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.text).not.toContain(PHONE);
    expect(meResponseSchema.parse(json(reply.text))).toEqual({
      user: {
        id: A.lan.userId,
        fullName: 'Lan',
        email: `${A.lan.userId}@spa.vn`,
        phoneMasked: '09xx xxx 678',
      },
      isOwner: false,
      memberships: [
        { branch: null, role: { id: A.chain, name: 'Lịch hẹn', systemKey: null } },
        {
          branch: { id: A.b1, name: 'CS Bình Thạnh' },
          role: { id: A.shift, name: 'Quản lý ca', systemKey: null },
        },
      ],
      // A chain-wide membership covers every active branch, never the archived one.
      branches: [
        { id: A.b1, name: 'CS Bình Thạnh' },
        { id: A.b2, name: 'CS Quận 1' },
      ],
      permissions: {
        'appointment.view': { all: false, branchIds: [], assigned: false, own: true },
        'chat.view': { all: false, branchIds: [], assigned: true, own: false },
        'shift.manage': { all: false, branchIds: [A.b1], assigned: false, own: false },
      },
    });
  });

  it('lists only the branches of branch memberships, and nothing for a user without any', async () => {
    const mai = await me(A.host, A.mai.token);
    expect(mai.user.id).toBe(A.mai.userId);
    expect(mai.branches).toEqual([{ id: A.b2, name: 'CS Quận 1' }]);
    expect(mai.permissions['shift.manage']?.branchIds).toEqual([A.b2]);
    const hoa = await me(A.host, A.hoa.token);
    expect(hoa).toMatchObject({ isOwner: false, memberships: [], branches: [], permissions: {} });
  });

  it('identity parameters, headers and other tenants never change the subject', async () => {
    const reply = await get(
      A.host,
      `/me?userId=${A.lan.userId}&tenantId=${B.tenantId}&sub=${B.lan.userId}`,
      A.hoa.token,
      [
        ['x-user-id', A.lan.userId],
        ['x-tenant-id', B.tenantId],
      ],
    );
    expect(reply.status).toBe(200);
    expect(meResponseSchema.parse(json(reply.text)).user.id).toBe(A.hoa.userId);
    // Tenant B's own user sees tenant B's data only.
    const b = await me(B.host, B.lan.token);
    expect(b.user.id).toBe(B.lan.userId);
    expect(b.branches.map((x) => x.id)).toEqual([B.b1, B.b2]);
    expect(JSON.stringify(b)).not.toContain(A.tenantId);
  });

  it('refuses anonymous, expired, revoked, disabled-user and wrong-tenant authentication', async () => {
    const t = await meTenant('Spa me refused', 'me-r.spa.localhost');
    expectUnauthenticated(await get(t.host, '/me'));
    const subject = { tid: t.tenantId, sub: t.lan.userId, sid: t.lan.sid };
    const expired = await signAccessToken(
      auth,
      subject,
      Date.now() - (auth.accessTokenTtlSeconds + 60) * 1000,
    );
    expectUnauthenticated(await get(t.host, '/me', expired), 'AUTH_TOKEN_EXPIRED');
    expectUnauthenticated(await get(A.host, '/me', t.lan.token)); // another tenant's host
    await withTenant(t.tenantId, (tx) => revokeSession(tx, t.lan.sid, 'self'));
    expectUnauthenticated(await get(t.host, '/me', t.lan.token));
    expect((await get(t.host, '/me', t.mai.token)).status).toBe(200);
    await withTenant(t.tenantId, (tx) =>
      tx
        .update(users)
        .set({ status: 'disabled', disabledAt: new Date() })
        .where(eq(users.id, t.mai.userId)),
    );
    expectUnauthenticated(await get(t.host, '/me', t.mai.token));
  });

  it('shows a committed permission change on the very next request (cache never stale)', async () => {
    const t = await meTenant('Spa me change', 'me-c.spa.localhost');
    expect((await me(t.host, t.lan.token)).permissions['shift.manage']?.branchIds).toEqual([t.b1]);
    await me(t.host, t.lan.token); // served from the cache now
    await withTenant(t.tenantId, (tx) =>
      tx
        .update(rolePermissions)
        .set({ scope: 'all' })
        .where(
          and(
            eq(rolePermissions.roleId, t.shift),
            eq(rolePermissions.permissionKey, 'shift.manage'),
          ),
        ),
    );
    expect((await me(t.host, t.lan.token)).permissions['shift.manage']).toEqual({
      all: true,
      branchIds: [],
      assigned: false,
      own: false,
    });
    // Assignment removal.
    await withTenant(t.tenantId, (tx) =>
      tx
        .delete(userBranchRoles)
        .where(and(eq(userBranchRoles.userId, t.lan.userId), eq(userBranchRoles.roleId, t.shift))),
    );
    const removed = await me(t.host, t.lan.token);
    expect(Object.keys(removed.permissions)).toEqual(['appointment.view']);
    expect(removed.memberships.map((m) => m.role.id)).toEqual([t.chain]);
    // Branch archive: Mai's only membership is at b2.
    expect((await me(t.host, t.mai.token)).permissions['chat.view']).toBeDefined();
    await withTenant(t.tenantId, (tx) =>
      tx
        .update(branches)
        .set({ status: 'archived', archivedAt: new Date() })
        .where(eq(branches.id, t.b2)),
    );
    expect(await me(t.host, t.mai.token)).toMatchObject({
      memberships: [],
      branches: [],
      permissions: {},
    });
    expect((await me(t.host, t.lan.token)).branches.map((b) => b.id)).toEqual([t.b1]);
  });

  it('answers a quiet 503 with Retry-After when the database is unreachable, never a cached grant', async () => {
    await me(A.host, A.lan.token); // cached
    vi.spyOn(PermissionsService.prototype, 'effectivePermissions').mockRejectedValue(
      new DbAccessError('DB_CLOSED'),
    );
    const reply = await get(A.host, '/me', A.lan.token);
    expect(reply.status).toBe(503);
    expect(reply.headers['retry-after']).toBe('5');
    expect(json(reply.text)).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });
});

// The shared contract itself (@spamkt/shared me.ts): pure, no server.
const U1 = '01900000-0000-7000-8000-00000000000a';
const U2 = '01900000-0000-7000-8000-00000000000b';
const ROLE = '01900000-0000-7000-8000-0000000000c1';

const valid: MeResponse = {
  user: { id: U1, fullName: 'Lan', email: 'lan@spa.vn', phoneMasked: '09xx xxx 678' },
  isOwner: false,
  memberships: [
    { branch: { id: U1, name: 'CS1' }, role: { id: ROLE, name: 'Sale', systemKey: 'sale' } },
    { branch: null, role: { id: ROLE, name: 'Ca', systemKey: null } },
  ],
  branches: [{ id: U1, name: 'CS1' }],
  permissions: {
    'chat.view': { all: false, branchIds: [U1], assigned: true, own: false },
    'customer.view': { all: true, branchIds: [], assigned: false, own: false },
  },
};

describe('shared contract: maskPhone', () => {
  it.each([
    ['+84912345678', '09xx xxx 678'],
    ['+84281234567', '02xx xxx 567'],
    ['+14155550123', '+1xx xxx 123'],
  ])('%s -> %s, never the middle digits', (e164, masked) => {
    expect(maskPhone(e164)).toBe(masked);
    expect(maskPhone(e164)).not.toContain(e164.slice(4, -3));
  });
});

describe('shared contract: meResponseSchema', () => {
  it('accepts a safe profile, eligible memberships and the permission unions', () => {
    expect(meResponseSchema.parse(valid)).toEqual(valid);
    const none = { ...valid, memberships: [], branches: [], permissions: {} };
    expect(meResponseSchema.safeParse(none).success).toBe(true);
    const noPhone = { ...valid, user: { ...valid.user, phoneMasked: null, email: null } };
    expect(meResponseSchema.safeParse(noPhone).success).toBe(true);
  });

  it.each([
    ['a credential field', { ...valid, user: { ...valid.user, passwordHash: 'x' } }],
    ['a full phone number', { ...valid, user: { ...valid.user, phoneMasked: '+84912345678' } }],
    ['the raw phone field', { ...valid, user: { ...valid.user, phoneE164: '+84912345678' } }],
    ['the user status', { ...valid, user: { ...valid.user, status: 'active' } }],
    ['a tenant id', { ...valid, tenantId: U1 }],
    ['an unknown permission', { ...valid, permissions: { 'x.y': valid.permissions['chat.view'] } }],
    [
      'an empty scope',
      {
        ...valid,
        permissions: { 'chat.view': { all: false, branchIds: [], assigned: false, own: false } },
      },
    ],
    [
      'a non-canonical all scope',
      {
        ...valid,
        permissions: { 'chat.view': { all: true, branchIds: [U2], assigned: false, own: false } },
      },
    ],
    [
      'an unknown system role',
      {
        ...valid,
        memberships: [{ branch: null, role: { id: ROLE, name: 'X', systemKey: 'admin' } }],
      },
    ],
    ['a branch without a uuid', { ...valid, branches: [{ id: 'cs1', name: 'CS1' }] }],
    ['a missing section', { user: valid.user, isOwner: false, memberships: [], branches: [] }],
  ])('rejects %s', (_label, body) => {
    expect(meResponseSchema.safeParse(body).success).toBe(false);
  });
});
