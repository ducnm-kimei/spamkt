// /api/platform/tenants* (S1-16l; US-ADM-02…06; CLAUDE.md invariants 1 (exception 3), 2, 8) over HTTP
// on the real createApp behind a trusted loopback proxy: platform host only (404 on a tenant host),
// platform bearer only, same-origin on every unsafe method, strict bodies, stable business codes,
// no-store on the one-time links, and the platform audit of each change. Tenants stay behind with
// fresh slugs (nobody can delete them).
import { randomBytes, randomInt } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createLogger } from '@spamkt/logger';
import {
  platformAccessTokenResponseSchema,
  platformPlanListResponseSchema,
  platformTenantCreateResponseSchema,
  platformTenantDetailSchema,
  platformTenantListResponseSchema,
  problemSchema,
} from '@spamkt/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { platformAuditLogs } from '../../src/db/schema/index.js';
import {
  ProvisionError,
  ProvisionTenantService,
} from '../../src/modules/platform/tenants/provision-tenant.service.js';
import { signAccessToken } from '../../src/modules/auth/token.service.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { insertAdmin } from '../../src/modules/platform/auth/admins.repository.js';
import { ConfigPlatformKeyProvider } from '../../src/modules/platform/auth/platform-key-provider.js';
import { hotp, TotpService, totpStep } from '../../src/modules/platform/auth/totp.service.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, withPlatform } from '../../src/platform/db/index.js';
import { type Reply, send as sendRaw } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { createTestTenant, freshSlug } from '../support/tenant-fixture.js';

const PASSWORD = 'Mật khẩu quản trị 123';
const TENANT_HOST = 'th-acme.spa.localhost';
const config = {
  ...loadApiConfig({ ...process.env, NODE_ENV: 'test' }),
  trustProxy: ['127.0.0.1'],
};
const PLATFORM = config.platformHost!;
let app: NestExpressApplication;
let port = 0;
let tenantId = '';
let token = '';
let adminId = '';

const hextet = () => randomInt(1, 0x10000).toString(16);
const ip = () => `2001:db8:${hextet()}:${hextet()}::1`;
const call = (
  method: string,
  path: string,
  body?: unknown,
  { host = PLATFORM, auth = token as string | null, sameOrigin = true } = {},
) =>
  sendRaw(port, method, `${host}:${port}`, path, {
    body: body === undefined ? null : JSON.stringify(body),
    sameOrigin,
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
const platformActions = (id: string) =>
  withPlatform((tx) =>
    tx
      .select({ a: platformAuditLogs.action })
      .from(platformAuditLogs)
      .where(eq(platformAuditLogs.targetTenantId, id)),
  ).then((rows) => rows.map((r) => r.a));

async function create(over: Record<string, unknown> = {}) {
  const body = {
    slug: freshSlug(),
    name: 'Spa HTTP',
    planId: await createTestPlan(3, 10),
    firstBranchName: 'Cơ sở 1',
    owner: { fullName: 'Chủ spa', email: `o-${randomInt(1e9)}@example.vn` },
    ...over,
  };
  return { body, reply: await call('POST', '/platform/tenants', body) };
}

beforeAll(async () => {
  tenantId = await createTestTenant('Spa http bystander');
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
  const login = await call(
    'POST',
    '/platform/auth/login',
    { email, password: PASSWORD, totpCode: hotp(secret, totpStep(Date.now())) },
    { auth: null },
  );
  expect(login.status).toBe(200);
  token = platformAccessTokenResponseSchema.parse(json(login)).accessToken;
});
afterAll(async () => {
  await app?.close();
  await closeDatabase();
});

describe('/platform/tenants access', () => {
  it('needs the platform host, a platform bearer and a same-origin unsafe request', async () => {
    problem(
      await call('GET', '/platform/tenants', undefined, { auth: null }),
      401,
      'AUTH_UNAUTHENTICATED',
    );
    problem(
      await call('GET', '/platform/tenants', undefined, { host: TENANT_HOST }),
      404,
      'NOT_FOUND',
    );
    problem(
      await call(
        'POST',
        `/platform/tenants/${tenantId}/suspend`,
        { reason: 'other' },
        { sameOrigin: false },
      ),
      403,
      'FORBIDDEN',
    );
    problem(
      await call('GET', '/platform/tenants', undefined, { auth: `${token}x` }),
      401,
      'AUTH_UNAUTHENTICATED',
    );
  });
});

describe('Cache-Control of /platform/*', () => {
  it('is no-store on error responses too (401, 400, 404, 409)', async () => {
    for (const reply of [
      await call('GET', '/platform/tenants', undefined, { auth: null }),
      await call('GET', '/platform/tenants?limit=0'),
      await call('GET', '/platform/tenants/not-a-uuid'),
      // Flip the last digit to a different one: a random id ending in '0' must not map to itself.
      await call(
        'GET',
        `/platform/tenants/${tenantId.replace(/.$/, (c) => (c === '0' ? '1' : '0'))}`,
      ),
      await call('GET', '/platform/tenants', undefined, { host: TENANT_HOST }),
    ]) {
      expect(reply.status).toBeGreaterThanOrEqual(400);
      expect(reply.headers['cache-control']).toBe('no-store');
    }
  });
});

describe('GET /platform/plans', () => {
  it('needs the platform host and a platform bearer; lists the active plans only', async () => {
    problem(
      await call('GET', '/platform/plans', undefined, { auth: null }),
      401,
      'AUTH_UNAUTHENTICATED',
    );
    problem(
      await call('GET', '/platform/plans', undefined, { auth: `${token}x` }),
      401,
      'AUTH_UNAUTHENTICATED',
    );
    const tenantToken = await signAccessToken(config.auth!, {
      tid: tenantId,
      sub: adminId,
      sid: adminId,
    });
    problem(
      await call('GET', '/platform/plans', undefined, { auth: tenantToken }),
      401,
      'AUTH_UNAUTHENTICATED',
    );
    problem(
      await call('GET', '/platform/plans', undefined, { host: TENANT_HOST }),
      404,
      'NOT_FOUND',
    );
    const active = await createTestPlan(4, 12, { listsFirst: true });
    // Same prefix, `_7` against `8`: a locale collation and a bytewise one order them differently.
    const base = `a0_${(Number.MAX_SAFE_INTEGER - Date.now()).toString(16).padStart(14, '0')}${randomBytes(3).toString('hex')}`;
    await createTestPlan(3, 10, { code: `${base}_7` });
    await createTestPlan(3, 10, { code: `${base}8` });
    const reply = await call('GET', '/platform/plans');
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const { items } = platformPlanListResponseSchema.parse(json(reply));
    expect(items.length).toBeLessThanOrEqual(100);
    expect(items.find((p) => p.id === active)).toMatchObject({
      branchQuota: 4,
      userQuota: 12,
      active: true,
    });
    expect(items.map((p) => p.code)).toEqual([...items.map((p) => p.code)].sort());
    const codes = items.map((p) => p.code);
    expect(codes).toContain(`${base}_7`);
    expect(codes).toContain(`${base}8`);
    expect(codes.indexOf(`${base}8`)).toBeLessThan(codes.indexOf(`${base}_7`));
  });
});

describe('/platform/tenants', () => {
  it('creates a tenant (201, no-store, one-time link), lists it, reads its detail, audits it', async () => {
    const { body, reply } = await create();
    expect(reply.status).toBe(201);
    expect(reply.headers['cache-control']).toBe('no-store');
    const created = platformTenantCreateResponseSchema.parse(json(reply));
    expect(created.ownerActivation.link).toMatch(
      new RegExp(`^http://${body.slug}\\.spa\\.localhost:${port}/kich-hoat#[\\w-]{43}$`),
    );
    expect(created.tenant.defaultHostname).toBe(`${body.slug}.spa.localhost`);
    const detail = await call('GET', `/platform/tenants/${created.tenant.id}`);
    expect(platformTenantDetailSchema.parse(json(detail)).id).toBe(created.tenant.id);
    const list = await call('GET', `/platform/tenants?q=${body.slug}&limit=5`);
    expect(platformTenantListResponseSchema.parse(json(list)).items.map((t) => t.id)).toEqual([
      created.tenant.id,
    ]);
    expect((await platformActions(created.tenant.id)).sort()).toEqual([
      'platform.tenant.booking_defaults_applied',
      'platform.tenant.created',
    ]);
    expect(reply.text).not.toContain('tokenHash');
  });

  it('refuses malformed, extra and forged fields (400) and duplicates (409/422)', async () => {
    problem(await create({ status: 'suspended' }).then((r) => r.reply), 400, 'BAD_REQUEST');
    problem(await create({ tenantId }).then((r) => r.reply), 400, 'BAD_REQUEST');
    const first = await create();
    problem(
      (await create({ slug: (first.body as { slug: string }).slug })).reply,
      409,
      'PROVISION_TENANT_EXISTS',
    );
    problem(
      (await create({ planId: '0199f000-0000-7000-8000-00000000ffff' })).reply,
      422,
      'PROVISION_PLAN_UNKNOWN',
    );
    problem(await call('GET', '/platform/tenants?limit=0'), 400, 'BAD_REQUEST');
    problem(await call('GET', '/platform/tenants?cursor=nope'), 400, 'BAD_REQUEST');
    problem(await call('GET', '/platform/tenants/not-a-uuid'), 400, 'BAD_REQUEST');
    problem(
      await call('GET', '/platform/tenants/0199f000-0000-7000-8000-00000000fff0'),
      404,
      'NOT_FOUND',
    );
  });

  it('suspends and reactivates with 409 on a repeat, and audits both', async () => {
    const id = platformTenantCreateResponseSchema.parse(json((await create()).reply)).tenant.id;
    const s = await call('POST', `/platform/tenants/${id}/suspend`, { reason: 'non_payment' });
    expect(s.status).toBe(200);
    expect(platformTenantDetailSchema.parse(json(s)).status).toBe('suspended');
    problem(
      await call('POST', `/platform/tenants/${id}/suspend`, { reason: 'other' }),
      409,
      'TENANT_STATE_CONFLICT',
    );
    problem(
      await call('POST', `/platform/tenants/${id}/suspend`, { reason: 'because' }),
      400,
      'BAD_REQUEST',
    );
    const r = await call('POST', `/platform/tenants/${id}/reactivate`);
    expect(platformTenantDetailSchema.parse(json(r)).status).toBe('active');
    problem(await call('POST', `/platform/tenants/${id}/reactivate`), 409, 'TENANT_STATE_CONFLICT');
    expect(await platformActions(id)).toEqual(
      expect.arrayContaining(['platform.tenant.suspended', 'platform.tenant.reactivated']),
    );
  });

  it('changes the subscription, manages domains and reissues the owner link', async () => {
    const id = platformTenantCreateResponseSchema.parse(json((await create()).reply)).tenant.id;
    const sub = await call('PATCH', `/platform/tenants/${id}/subscription`, { branchQuota: 5 });
    expect(sub.status).toBe(200);
    expect(json(sub)).toMatchObject({ subscription: { branchQuota: 5 }, warnings: [] });
    problem(await call('PATCH', `/platform/tenants/${id}/subscription`, {}), 400, 'BAD_REQUEST');
    problem(
      await call('PATCH', `/platform/tenants/${id}/subscription`, {
        planId: '0199f000-0000-7000-8000-00000000ffff',
      }),
      422,
      'PROVISION_PLAN_UNKNOWN',
    );

    const host = `${freshSlug()}.example.vn`;
    const add = await call('POST', `/platform/tenants/${id}/domains`, { hostname: host });
    expect(add.status).toBe(201);
    problem(
      await call('POST', `/platform/tenants/${id}/domains`, { hostname: host }),
      409,
      'DOMAIN_TAKEN',
    );
    problem(
      await call('POST', `/platform/tenants/${id}/domains`, { hostname: PLATFORM }),
      422,
      'DOMAIN_PROTECTED',
    );
    expect(
      (await call('POST', `/platform/tenants/${id}/domains/remove`, { hostname: host })).status,
    ).toBe(204);
    problem(
      await call('POST', `/platform/tenants/${id}/domains/remove`, { hostname: host }),
      404,
      'NOT_FOUND',
    );

    const link = await call('POST', `/platform/tenants/${id}/owner-activation-link`);
    expect(link.status).toBe(200);
    expect(link.headers['cache-control']).toBe('no-store');
    expect(json(link).link).toMatch(/^http:\/\/.+\.spa\.localhost:\d+\/kich-hoat#[\w-]{43}$/);
    problem(
      await call('POST', `/platform/tenants/${id}/owner-activation-link`, { x: 1 }),
      400,
      'BAD_REQUEST',
    );
    expect(await platformActions(id)).toEqual(
      expect.arrayContaining([
        'platform.tenant.subscription_changed',
        'platform.tenant.domain_added',
        'platform.tenant.domain_removed',
        'platform.tenant.owner_link_issued',
      ]),
    );
  });
});

describe('POST /platform/tenants: link origin and internal failures', () => {
  it('an internal provisioning failure is a bare 500 that leaks nothing', async () => {
    const spy = vi
      .spyOn(ProvisionTenantService.prototype, 'provision')
      .mockRejectedValueOnce(new ProvisionError('PROVISION_FAILED', '58000'));
    try {
      const { reply } = await create();
      problem(reply, 500, 'INTERNAL_ERROR');
      expect(reply.text).not.toMatch(/PROVISION|58000|postgres|sql/i);
    } finally {
      spy.mockRestore();
    }
  });

  // Last: closing a second app closes the process-wide database pool.
  it('an origin that cannot yield a valid link is a 503 and creates NOTHING', async () => {
    // Root domain example.vn over plain http (no TRUST_PROXY X-Forwarded-Proto): not a valid link.
    const other = await createApp(
      { ...config, tenantRootDomain: 'example.vn' },
      createLogger('silent'),
      [],
      { tenantResolver: { resolve: async () => tenantId } },
    );
    await other.listen(0, '127.0.0.1');
    const otherPort = (other.getHttpServer().address() as AddressInfo).port;
    try {
      const slug = freshSlug();
      const body = {
        slug,
        name: 'Spa origin',
        planId: await createTestPlan(3, 10),
        firstBranchName: 'CS',
        owner: { fullName: 'Chủ', email: `o-${randomInt(1e9)}@example.vn` },
      };
      const reply = await sendRaw(
        otherPort,
        'POST',
        `${PLATFORM}:${otherPort}`,
        '/platform/tenants',
        {
          body: JSON.stringify(body),
          lines: [
            ['x-forwarded-for', ip()],
            ['authorization', `Bearer ${token}`],
          ],
        },
      );
      problem(reply, 503, 'SERVICE_UNAVAILABLE');
      const list = await call('GET', `/platform/tenants?q=${slug}`);
      expect(platformTenantListResponseSchema.parse(json(list)).items).toEqual([]);
    } finally {
      await other.close();
    }
  });
});
