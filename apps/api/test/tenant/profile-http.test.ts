// GET /api/tenant and GET /api/tenant/subscription (S1-12a) over HTTP: the four authorization cases
// (allowed, missing permission, other tenant's host, cross-tenant data), strict projection, no
// secrets, an inactive plan and over-quota usage staying visible.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, plans, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { TENANT_MODELS } from '../../src/modules/tenant/tenant.controller.js';
import { closeDatabase, withPlatform, withTenant } from '../../src/platform/db/index.js';
import {
  tenantProfileResponseSchema,
  tenantSettingsUpdateRequestSchema,
  tenantSubscriptionResponseSchema,
} from '@spamkt/shared';
import { send } from '../support/http.js';
import {
  bindHost,
  codeOf,
  json,
  type Server,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createBareTenant, insertSubscription } from '../support/bare-tenant-fixture.js';

const HOST_A = 'prof-a.spa.localhost';
const HOST_B = 'prof-b.spa.localhost';
let server: Server;
let tenantA = '';
let tenantB = '';
let owner: Awaited<ReturnType<typeof signedIn>>;
let sale: Awaited<ReturnType<typeof signedIn>>;
let ownerB: Awaited<ReturnType<typeof signedIn>>;

const get = (path: string, token?: string, host = HOST_A) =>
  send(server.port, 'GET', `${host}:${server.port}`, path, {
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });

async function subscribe(
  tid: string,
  planCode: string,
  active: boolean,
  quotas: [number, number],
  used: number,
) {
  const planId = uuidv7();
  await withPlatform((tx) =>
    tx.insert(plans).values({
      id: planId,
      code: planCode,
      name: `Plan ${planCode}`,
      maxBranches: 5,
      maxUsers: 9,
      active,
    }),
  );
  await insertSubscription(tid, { planId, branchQuota: quotas[0], userQuota: quotas[1] });
  await withTenant(tid, (tx) => tx.execute(sql`UPDATE subscriptions SET used_branches = ${used}`));
}

beforeAll(async () => {
  tenantA = await createBareTenant('Spa profile A');
  tenantB = await createBareTenant('Spa profile B');
  bindHost(HOST_A, tenantA);
  bindHost(HOST_B, tenantB);
  owner = await signedIn(tenantA, 'Chu');
  sale = await signedIn(tenantA, 'Sale');
  ownerB = await signedIn(tenantB, 'Chu B');
  for (const [tid, grants] of [
    [
      tenantA,
      [
        [owner, 'owner'],
        [sale, 'sale'],
      ],
    ],
    [tenantB, [[ownerB, 'owner']]],
  ] as const) {
    await withTenant(tid, async (tx) => {
      const ids = await seedSystemRoles(tx, tid);
      for (const [u, r] of grants) {
        await tx
          .insert(userBranchRoles)
          .values({ tenantId: tid, userId: u.userId, branchId: null, roleId: ids[r] });
      }
    });
  }
  const code = uuidv7().replaceAll('-', '').slice(-12);
  // Retired plan and use above the quota: both stay visible.
  await subscribe(tenantA, `old_${code}`, false, [2, 7], 99);
  // Live counts: 3 branches (1 archived) -> 2, and the 2 signed-in users (+ owner of B is elsewhere).
  await withTenant(tenantA, (tx) =>
    tx.insert(branches).values([
      { id: uuidv7(), tenantId: tenantA, name: 'CS 1' },
      { id: uuidv7(), tenantId: tenantA, name: 'CS 2' },
      {
        id: uuidv7(),
        tenantId: tenantA,
        name: 'CS cũ',
        status: 'archived',
        archivedAt: new Date(),
      },
    ]),
  );
  await withTenant(tenantA, (tx) =>
    tx.execute(sql`UPDATE tenants SET settings = settings || '{"future":"x"}'`),
  );
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('GET /api/tenant', () => {
  it('401 anonymous; any signed-in staff reads only the strict projection of their own tenant', async () => {
    expect(codeOf(await get('/tenant'))).toBe('401 AUTH_UNAUTHENTICATED');
    for (const who of [owner, sale]) {
      const reply = await get('/tenant', who.token);
      expect([reply.status, reply.headers['cache-control']]).toEqual([200, 'no-store']);
      const body = tenantProfileResponseSchema.parse(json(reply.text));
      expect(body).toMatchObject({
        id: tenantA,
        name: 'Spa profile A',
        settings: {
          loginOtp: 'off',
          brandColor: null,
          pushPrivacy: true,
          slaMinutes: 15,
          consentTextVersion: null,
        },
      });
      expect(body.warnings).toEqual([]);
      expect(body.defaultHostname).toBe(`${body.slug}.spa.localhost`);
      expect(reply.text).not.toContain('future');
      expect(reply.text).not.toContain('status');
    }
  });

  it('another tenant: its token on this host is rejected; its own host shows only its own data', async () => {
    expect((await get('/tenant', ownerB.token)).status).toBe(401);
    const own = json((await get('/tenant', ownerB.token, HOST_B)).text);
    expect(own.id).toBe(tenantB);
  });

  it('never 500s on a bad stored loginOtp: reports the effective mode (fail closed)', async () => {
    await withTenant(tenantA, (tx) =>
      tx.execute(sql`UPDATE tenants SET settings = '{"loginOtp":"totp"}'`),
    );
    const reply = await get('/tenant', owner.token);
    expect(reply.status).toBe(200);
    expect(json(reply.text).settings).toEqual({
      loginOtp: 'on',
      brandColor: null,
      pushPrivacy: true,
      slaMinutes: 15,
      consentTextVersion: null,
    });
    await withTenant(tenantA, (tx) => tx.execute(sql`UPDATE tenants SET settings = '{}'`));
    expect(json((await get('/tenant', owner.token)).text).settings).toEqual({
      loginOtp: 'off',
      brandColor: null,
      pushPrivacy: true,
      slaMinutes: 15,
      consentTextVersion: null,
    });
  });

  it('reads the brand colour as lowercase hex; legacy names map, invalid values are null', async () => {
    const read = async (value: string) => {
      await withTenant(tenantA, (tx) =>
        tx.execute(
          sql`UPDATE tenants SET settings = ${JSON.stringify({ brandColor: value })}::jsonb`,
        ),
      );
      const { settings } = json((await get('/tenant', owner.token)).text);
      return (settings as { brandColor: unknown }).brandColor;
    };
    expect(await read('teal')).toBe('#087970');
    expect(await read('#AA3366')).toBe('#aa3366');
    expect(await read('#fff')).toBeNull();
    expect(await read('rubbish')).toBeNull();
    await withTenant(tenantA, (tx) => tx.execute(sql`UPDATE tenants SET settings = '{}'`));
  });

  it('documents the same fields in Swagger as the zod contract', () => {
    const doc = (c: new () => object) =>
      Object.keys(Reflect.getMetadata('swagger/apiModelPropertiesArray', c.prototype) ?? {});
    expect(Object.values(TENANT_MODELS)).toHaveLength(8);
    expect(doc(TENANT_MODELS.TenantProfileDto).length).toBe(
      Object.keys(tenantProfileResponseSchema.shape).length,
    );
  });
});

describe('GET /api/tenant/subscription', () => {
  it('401 anonymous, 403 without subscription.manage', async () => {
    expect(codeOf(await get('/tenant/subscription'))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await get('/tenant/subscription', sale.token))).toBe('403 PERMISSION_DENIED');
  });

  it('the owner sees the retired plan, effective quotas and usage above the quota', async () => {
    const reply = await get('/tenant/subscription', owner.token);
    expect([reply.status, reply.headers['cache-control']]).toEqual([200, 'no-store']);
    const body = tenantSubscriptionResponseSchema.parse(json(reply.text));
    expect(body).toMatchObject({
      branchQuota: 2,
      userQuota: 7,
      usedBranches: 2, // counted, not the stale column (99)
      usedUsers: 2,
      endsAt: null,
    });
    expect(body.plan.active).toBe(false);
  });

  it("cross-tenant: another tenant without a subscription gets 404, never this tenant's", async () => {
    expect(codeOf(await get('/tenant/subscription', ownerB.token, HOST_B))).toBe('404 NOT_FOUND');
    expect((await get('/tenant/subscription', ownerB.token)).status).toBe(401);
  });
});

describe('tenant privacy projection and DTO contract (S3-14c)', () => {
  it.each([
    [{}, true],
    [{ push: 'garbage' }, true],
    [{ push: { privacyMode: 'false' } }, true],
    [{ push: { privacyMode: false } }, false],
  ])('projects fail-closed privacy for %j to any staff', async (settings, expected) => {
    await withTenant(tenantA, (tx) =>
      tx.execute(
        sql`UPDATE tenants SET settings = ${JSON.stringify(settings)}::jsonb WHERE id = ${tenantA}`,
      ),
    );
    for (const who of [owner, sale]) {
      const reply = await get('/tenant', who.token);
      expect(reply.status).toBe(200);
      expect(json(reply.text).settings).toMatchObject({ pushPrivacy: expected });
    }
  });
  it('TENANT_MODELS settings fields match strict zod request and response contracts', () => {
    const fields = (c: new () => object) =>
      (Reflect.getMetadata('swagger/apiModelPropertiesArray', c.prototype) as string[])
        .map((k) => k.replace(/^:/, ''))
        .sort();
    expect(fields(TENANT_MODELS.TenantSettingsDto)).toEqual(
      Object.keys(tenantProfileResponseSchema.shape.settings.shape).sort(),
    );
    expect(fields(TENANT_MODELS.TenantSettingsUpdateDto)).toEqual(
      Object.keys(tenantSettingsUpdateRequestSchema.shape).sort(),
    );
  });
});
