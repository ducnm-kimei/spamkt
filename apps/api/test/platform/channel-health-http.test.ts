// /api/platform/channel-health* (S2-18c; US-ADM-07; Q-25 (b); CLAUDE.md invariants 1 (exception 3),
// 2, 3, 7, 8) over HTTP on the real createApp behind a trusted loopback proxy: platform host and
// platform bearer only (404 on a tenant host), read-only (no write route, no audit row), strict
// query, and a body with no branch, Zalo name, Zalo id or session.
import { randomInt } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createLogger } from '@spamkt/logger';
import {
  platformAccessTokenResponseSchema,
  platformChannelHealthListSchema,
  platformChannelHealthTenantDetailSchema,
  problemSchema,
} from '@spamkt/shared';
import { count, eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { auditLogs, branches, platformAuditLogs, users } from '../../src/db/schema/index.js';
import { signAccessToken } from '../../src/modules/auth/token.service.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { insertAdmin } from '../../src/modules/platform/auth/admins.repository.js';
import { ConfigPlatformKeyProvider } from '../../src/modules/platform/auth/platform-key-provider.js';
import { hotp, TotpService, totpStep } from '../../src/modules/platform/auth/totp.service.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, withPlatform, withTenant } from '../../src/platform/db/index.js';
import { onGatewayConnection } from '../support/db.js';
import { type Reply, send as sendRaw } from '../support/http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const PASSWORD = 'Mật khẩu quản trị 123';
const TENANT_HOST = `ch-${uuidv7()}.spa.localhost`;
const config = {
  ...loadApiConfig({ ...process.env, NODE_ENV: 'test' }),
  trustProxy: ['127.0.0.1'],
};
const PLATFORM = config.platformHost!;
const BRANCH_NAME = `Cơ sở bí mật ${uuidv7()}`;
const ZALO_NAME = `Zalo tên riêng ${uuidv7()}`;
const ZALO_UID = `uid-${uuidv7()}`;
const RUN = uuidv7().replaceAll('-', '').slice(-12);
let app: NestExpressApplication;
let port = 0;
let tenantId = '';
let accountId = '';
let token = '';
let adminId = '';

const hextet = () => randomInt(1, 0x10000).toString(16);
const ip = () => `2001:db8:${hextet()}:${hextet()}::1`;
const call = (
  method: string,
  path: string,
  { host = PLATFORM, auth = token as string | null } = {},
) =>
  sendRaw(port, method, `${host}:${port}`, path, {
    body: method === 'GET' ? null : '{}',
    lines: [
      ['x-forwarded-for', ip()],
      ...(auth === null ? [] : [['authorization', `Bearer ${auth}`] as const]),
    ],
  });
const json = (r: Reply) => JSON.parse(r.text) as Record<string, unknown>;
const problem = (r: Reply, status: number, code: string) => {
  expect(r.status).toBe(status);
  expect(problemSchema.parse(json(r))).toMatchObject({ status, code });
};
/** A problem without its per-request fields (instance, requestId). */
const shape = (r: Reply) => {
  const { type, title, status, code } = problemSchema.parse(json(r));
  return { httpStatus: r.status, type, title, status, code };
};
const scrub = (text: string) => {
  for (const value of [
    'branch',
    'Branch',
    'displayName',
    'selfUid',
    'session_enc',
    'sessionEnc',
    BRANCH_NAME,
    ZALO_NAME,
    ZALO_UID,
  ]) {
    expect(text).not.toContain(value);
  }
};
const LIST = '/platform/channel-health';
const detail = (id: string) => `/platform/channel-health/tenants/${id}`;

beforeAll(async () => {
  tenantId = await createTestTenant(`Spa kênh ${RUN}`);
  const branchId = uuidv7();
  const userId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: BRANCH_NAME });
    await tx.insert(users).values({
      id: userId,
      tenantId,
      fullName: `Owner ${userId}`,
      email: `${userId}@example.vn`,
    });
  });
  const made = await withTenant(tenantId, (tx) =>
    createChannelAccount(tx, { tenantId, branchId, createdBy: userId, kind: 'zalo_personal' }, 1),
  );
  if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  accountId = made.id;
  // spa_gateway is the only writer of the Zalo name and uid: they must never reach the platform.
  await onGatewayConnection(async (query) => {
    await query('BEGIN');
    try {
      await query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await query('UPDATE channel_accounts SET self_uid = $1, display_name = $2 WHERE id = $3', [
        ZALO_UID,
        ZALO_NAME,
        accountId,
      ]);
      await query('COMMIT');
    } catch (error) {
      await query('ROLLBACK');
      throw error;
    }
  });
  const resolver = {
    resolve: async (req: IncomingMessage) => {
      if ((req.headers.host ?? '').split(':', 1)[0] === TENANT_HOST) return tenantId;
      throw new Error('unknown host in test');
    },
  };
  app = await createApp(config, createLogger('silent'), [], { tenantResolver: resolver });
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
  const totp = new TotpService(new ConfigPlatformKeyProvider(config));
  const secret = totp.generateSecret();
  const sealed = await totp.sealForNewAdmin(secret);
  adminId = sealed.id;
  const email = `root-${adminId}@example.vn`;
  await withPlatform(async (tx) =>
    insertAdmin(tx, {
      id: adminId,
      email,
      fullName: 'Quản trị',
      passwordHash: await new PasswordService().hash(PASSWORD),
      totpSecretEnc: sealed.totpSecretEnc,
      confirmedStep: totpStep(Date.now()) - 5,
    }),
  );
  const login = await sendRaw(port, 'POST', `${PLATFORM}:${port}`, '/platform/auth/login', {
    body: JSON.stringify({
      email,
      password: PASSWORD,
      totpCode: hotp(secret, totpStep(Date.now())),
    }),
    lines: [['x-forwarded-for', ip()]],
  });
  expect(login.status).toBe(200);
  token = platformAccessTokenResponseSchema.parse(json(login)).accessToken;
});
afterAll(async () => {
  await app?.close();
  await closeDatabase();
});

describe('GET /platform/channel-health', () => {
  it('answers a Super Admin on the platform host with the platform view, no personal field', async () => {
    // Other suites' tenants are listed too: the body is narrowed to this suite's tenant.
    const reply = await call('GET', `${LIST}?filter=all&limit=100&q=${RUN}`);
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const body = platformChannelHealthListSchema.parse(json(reply));
    expect(Number.isFinite(Date.parse(body.asOf))).toBe(true);
    expect(body.overview.total).toBeGreaterThanOrEqual(1);
    expect(body.items.map((i) => i.tenantId)).toEqual([tenantId]);
    expect(body.items[0]).toMatchObject({ accounts: 1, byState: { qr_required: 1 } });
    scrub(reply.text);
    // The default filter (unhealthy) shows it too: qr_required is not connected.
    const byDefault = await call('GET', `${LIST}?q=${RUN}`);
    expect(byDefault.status).toBe(200);
    const unhealthy = platformChannelHealthListSchema.parse(json(byDefault));
    expect(unhealthy.items.map((i) => i.tenantId)).toEqual([tenantId]);
    scrub(byDefault.text);
  });

  it('lists the accounts of one tenant without branch, Zalo name, uid or session', async () => {
    const reply = await call('GET', detail(tenantId));
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const body = platformChannelHealthTenantDetailSchema.parse(json(reply));
    expect(body.tenant.id).toBe(tenantId);
    expect(body.items.map((i) => i.channelAccountId)).toEqual([accountId]);
    expect(body.items[0]).toMatchObject({ sessionState: 'qr_required', kind: 'zalo_personal' });
    scrub(reply.text);
  });

  it('needs a platform session: none is 401, a tenant token is refused like other platform routes', async () => {
    for (const path of [LIST, detail(tenantId)]) {
      problem(await call('GET', path, { auth: null }), 401, 'AUTH_UNAUTHENTICATED');
      problem(await call('GET', path, { auth: `${token}x` }), 401, 'AUTH_UNAUTHENTICATED');
    }
    const tenantToken = await signAccessToken(config.auth!, {
      tid: tenantId,
      sub: uuidv7(),
      sid: uuidv7(),
    });
    const reference = shape(await call('GET', '/platform/tenants', { auth: tenantToken }));
    expect(reference.httpStatus).toBeGreaterThanOrEqual(401);
    for (const path of [LIST, detail(tenantId)]) {
      expect(shape(await call('GET', path, { auth: tenantToken }))).toEqual(reference);
    }
  });

  it('is 404 on a tenant host for both routes', async () => {
    for (const path of [LIST, detail(tenantId)]) {
      problem(await call('GET', path, { host: TENANT_HOST }), 404, 'NOT_FOUND');
      problem(await call('GET', path, { host: TENANT_HOST, auth: null }), 404, 'NOT_FOUND');
    }
  });

  it('a malformed or unknown tenant id is 404, like GET /platform/tenants/:id of an unknown tenant', async () => {
    const unknown = uuidv7();
    const reference = shape(await call('GET', `/platform/tenants/${unknown}`));
    expect(reference).toMatchObject({ httpStatus: 404, code: 'NOT_FOUND' });
    expect(shape(await call('GET', detail(unknown)))).toEqual(reference);
    expect(shape(await call('GET', detail('not-a-uuid')))).toEqual(reference);
    expect(shape(await call('GET', detail(`${tenantId}x`)))).toEqual(reference);
  });

  it('refuses an unknown or malformed query with 400', async () => {
    for (const path of [
      `${LIST}?status=active`,
      `${LIST}?filter=healthy`,
      `${LIST}?limit=0`,
      `${LIST}?limit=101`,
      `${LIST}?limit=1e2`,
      `${LIST}?cursor=nope`,
      `${LIST}?q=${'x'.repeat(101)}`,
      `${detail(tenantId)}?filter=all`,
      `${detail(tenantId)}?q=spa`,
      `${detail(tenantId)}?limit=0`,
      `${detail(tenantId)}?cursor=nope`,
    ]) {
      problem(await call('GET', path), 400, 'BAD_REQUEST');
    }
  });

  it('has no write route: POST, PATCH, PUT and DELETE answer like an unknown platform route', async () => {
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      const reference = shape(await call(method, `/platform/no-such-route-${uuidv7()}`));
      for (const path of [LIST, detail(tenantId)]) {
        expect(shape(await call(method, path))).toEqual(reference);
      }
    }
  });

  it('viewing writes no tenant or platform audit row', async () => {
    const counts = async () => ({
      tenant: (
        await withTenant(tenantId, (tx) =>
          tx.select({ n: count() }).from(auditLogs).where(eq(auditLogs.tenantId, tenantId)),
        )
      )[0]!.n,
      platform: (
        await withPlatform((tx) =>
          tx
            .select({ n: count() })
            .from(platformAuditLogs)
            .where(eq(platformAuditLogs.adminId, adminId)),
        )
      )[0]!.n,
      target: (
        await withPlatform((tx) =>
          tx
            .select({ n: count() })
            .from(platformAuditLogs)
            .where(eq(platformAuditLogs.targetTenantId, tenantId)),
        )
      )[0]!.n,
    });
    const before = await counts();
    expect((await call('GET', `${LIST}?filter=all`)).status).toBe(200);
    expect((await call('GET', detail(tenantId))).status).toBe(200);
    expect(await counts()).toEqual(before);
  });
});
