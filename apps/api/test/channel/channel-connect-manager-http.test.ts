// S15-03c (Q-27 (3), ADR 0003 M9, permissions.md §2 / §3 rule 4 / §6; CLAUDE.md invariants 2, 3):
// the Quản lý system role holds channel.connect at `branch` over real HTTP guards and tenant hosts.
// Manager at B1: connect, re-scan and QR inside B1 (by the account's branch links), never B2 or
// tenant B (404); remove only an account whose single link is B1 (a shared one is 403, an
// out-of-scope one 404); branch lists are read in scope and never edited (`all` only). Custom roles
// never hold it (422 INVALID_GRANT); assigning the Manager role needs channel.connect where it is
// assigned (403 ROLE_ESCALATION without it). Only Compose Postgres/Redis; no gateway, no external
// service. System roles come from seedSystemRoles (the TS templates); the provision_tenant copy of
// the template is checked by test/db/channel-connect-manager-grant.test.sql.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  channelAccountQrSchema,
  channelAccountSchema,
  channelBranchLinksSchema,
  PERMISSION_CATALOGUE,
  PERMISSIONS,
  type Permission,
  type PermissionScope,
  SYSTEM_ROLE_TEMPLATES,
} from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  branches,
  plans,
  rolePermissions,
  roles,
  userBranchRoles,
} from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { seedSystemRoles, type SystemRoleIds } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withPlatform, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { send, type Reply } from '../support/http.js';
import { nextPhone } from '../support/permission-world.js';
import {
  codeOf,
  config,
  json,
  type Server,
  signedIn,
  type SignedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const SYSTEM_ONLY = PERMISSIONS.filter((name) => PERMISSION_CATALOGUE[name].systemOnly);
const HOST_A = `cm-a-${uuidv7()}.spa.localhost`;
const HOST_B = `cm-b-${uuidv7()}.spa.localhost`;
let server: Server;
let tenantA: string;
let tenantB: string;
let b1: string;
let b2: string;
let owner: SignedIn;
let manager: SignedIn;
let sale: SignedIn;
/** user.manage at B1 through a custom clone of Quản lý without its system-only permissions. */
let userManager: SignedIn;
/** A second Manager at B1 whose assignment the revocation case removes. */
let revoked: SignedIn;
let ownerB: SignedIn;
let roleIds: SystemRoleIds;
let foreignAccount: string;
let foreignBranch: string;
/** The Manager's POST /channel-accounts at B1, made before any other account sits on B1. */
let connected: Reply;

function noSecrets(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    expect(['selfUid', 'sessionEnc', 'sessionKeyVersion', 'sendLimits']).not.toContain(key);
    noSecrets(child);
  }
}
async function call(method: string, path: string, token = manager.token, body?: unknown) {
  const reply = await send(server.port, method, `${HOST_A}:${server.port}`, path, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    lines: [['authorization', `Bearer ${token}`]],
  });
  expect(reply.headers['cache-control'], `${method} ${path}: ${reply.status}`).toBe('no-store');
  if (reply.status < 300 && reply.text) noSecrets(json(reply.text));
  return reply;
}
async function branch(tenantId = tenantA) {
  const id = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.insert(branches).values({ id, tenantId, name: `Branch ${id}` }),
  );
  return id;
}
/** An active account made on `branchId` (fixture limit 10, not the API's per-branch limit). */
async function account(branchId: string, tenantId = tenantA, createdBy = owner.userId) {
  const result = await withTenant(tenantId, (tx) =>
    createChannelAccount(tx, { tenantId, branchId, kind: 'zalo_personal', createdBy }, 10),
  );
  if (!result.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  return result.id;
}
async function link(accountId: string, branchId: string) {
  await withTenant(tenantA, (tx) =>
    tx.execute(sql`
      INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id)
      VALUES (${tenantA}, ${accountId}, ${branchId})
    `),
  );
}
async function lifecycleOf(accountId: string) {
  const rows = await withTenant(tenantA, (tx) =>
    tx.execute<{ lifecycle: string }>(
      sql`SELECT lifecycle FROM channel_accounts WHERE id = ${accountId}`,
    ),
  );
  return rows.rows[0]?.lifecycle;
}
/** Accounts linked to B1 only, to B1 and B2, and to B2 only. */
async function accounts() {
  const onlyB1 = await account(b1);
  const shared = await account(b1);
  await link(shared, b2);
  const onlyB2 = await account(b2);
  return { onlyB1, shared, onlyB2 };
}

beforeAll(async () => {
  tenantA = await createTestTenant(`Connect manager A ${uuidv7()}`);
  tenantB = await createTestTenant(`Connect manager B ${uuidv7()}`);
  // POST /users needs a subscription with a user quota (409 SUBSCRIPTION_MISSING without one).
  const [trial] = await withPlatform((tx) =>
    tx.select({ id: plans.id }).from(plans).where(eq(plans.code, 'trial')),
  );
  await insertSubscription(tenantA, { planId: trial!.id, branchQuota: 3, userQuota: 20 });
  [b1, b2] = [await branch(), await branch()];
  owner = await signedIn(tenantA, `Owner ${uuidv7()}`);
  manager = await signedIn(tenantA, `Manager ${uuidv7()}`);
  sale = await signedIn(tenantA, `Sale ${uuidv7()}`);
  userManager = await signedIn(tenantA, `User manager ${uuidv7()}`);
  revoked = await signedIn(tenantA, `Revoked ${uuidv7()}`);
  ownerB = await signedIn(tenantB, `Owner B ${uuidv7()}`);
  await withTenant(tenantA, async (tx) => {
    const ids = await seedSystemRoles(tx, tenantA);
    roleIds = ids;
    const cloneId = uuidv7();
    await tx.insert(roles).values({ id: cloneId, tenantId: tenantA, name: `Clone ${cloneId}` });
    await tx.insert(rolePermissions).values(
      Object.entries(SYSTEM_ROLE_TEMPLATES.manager.grants)
        // A custom clone of Quản lý never carries a system-only permission (Q-88, ADR 0003 M9).
        .filter(([permission]) => !PERMISSION_CATALOGUE[permission as Permission].systemOnly)
        .map(([permissionKey, scope]) => ({
          tenantId: tenantA,
          roleId: cloneId,
          permissionKey,
          scope: scope as PermissionScope,
        })),
    );
    await tx.insert(userBranchRoles).values([
      { tenantId: tenantA, userId: owner.userId, roleId: ids.owner, branchId: null },
      { tenantId: tenantA, userId: manager.userId, roleId: ids.manager, branchId: b1 },
      { tenantId: tenantA, userId: sale.userId, roleId: ids.sale, branchId: b1 },
      { tenantId: tenantA, userId: userManager.userId, roleId: cloneId, branchId: b1 },
      { tenantId: tenantA, userId: revoked.userId, roleId: ids.manager, branchId: b1 },
    ]);
  });
  await withTenant(tenantB, async (tx) => {
    const ids = await seedSystemRoles(tx, tenantB);
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: tenantB, userId: ownerB.userId, roleId: ids.owner, branchId: null });
  });
  foreignBranch = await branch(tenantB);
  foreignAccount = await account(foreignBranch, tenantB, ownerB.userId);
  const app = await createApp(config, createLogger('debug', { write: () => undefined }), [], {
    tenantResolver: {
      resolve: async (req) => {
        const host = (req.headers.host ?? '').split(':', 1)[0];
        if (host === HOST_A) return tenantA;
        if (host === HOST_B) return tenantB;
        throw new Error('UNKNOWN_TEST_HOST');
      },
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
  connected = await call('POST', '/channel-accounts', manager.token, { branchId: b1 });
});
afterAll(async () => {
  try {
    await server?.app.close();
  } finally {
    await closeDatabase();
  }
});

describe('POST /channel-accounts', () => {
  it('Manager connects at B1 (201); B2 and a tenant B branch are 404; Sale is 403', async () => {
    expect(connected.status, connected.text).toBe(201);
    const made = channelAccountSchema.parse(json(connected.text));
    expect(made.branchId).toBe(b1);
    expect(await lifecycleOf(made.id)).toBe('active');
    for (const branchId of [b2, foreignBranch]) {
      expect(codeOf(await call('POST', '/channel-accounts', manager.token, { branchId }))).toBe(
        '404 NOT_FOUND',
      );
    }
    expect(codeOf(await call('POST', '/channel-accounts', sale.token, { branchId: b1 }))).toBe(
      '403 PERMISSION_DENIED',
    );
  });
});

describe('re-scan and QR', () => {
  it('Manager: an account linked to B1 (alone or with B2) 200; only B2 or tenant B 404', async () => {
    const { onlyB1, shared, onlyB2 } = await accounts();
    for (const [id, want] of [
      [onlyB1, '200'],
      [shared, '200'],
      [onlyB2, '404 NOT_FOUND'],
      [foreignAccount, '404 NOT_FOUND'],
    ] as const) {
      const rescan = await call('POST', `/channel-accounts/${id}/rescan`, manager.token, {
        confirm: true,
      });
      expect(codeOf(rescan), `rescan ${id}`).toBe(want);
      if (want === '200') channelAccountSchema.parse(json(rescan.text));
      const qr = await call('GET', `/channel-accounts/${id}/qr`);
      expect(codeOf(qr), `qr ${id}`).toBe(want);
      if (want === '200') expect(channelAccountQrSchema.parse(json(qr.text)).id).toBe(id);
    }
  });
});

describe('DELETE /channel-accounts/:id', () => {
  it('Manager removes an account linked to B1 only (204); shared 403; only B2 404', async () => {
    const { onlyB1, shared, onlyB2 } = await accounts();
    expect(codeOf(await call('DELETE', `/channel-accounts/${shared}`))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(codeOf(await call('DELETE', `/channel-accounts/${onlyB2}`))).toBe('404 NOT_FOUND');
    expect(codeOf(await call('DELETE', `/channel-accounts/${foreignAccount}`))).toBe(
      '404 NOT_FOUND',
    );
    expect(await lifecycleOf(shared)).toBe('active');
    expect(await lifecycleOf(onlyB2)).toBe('active');
    const removed = await call('DELETE', `/channel-accounts/${onlyB1}`);
    expect(removed.status).toBe(204);
    expect(removed.text).toBe('');
    expect(await lifecycleOf(onlyB1)).toBe('removed');
  });
});

describe('branch lists', () => {
  it('Manager: PUT is 403 and changes nothing', async () => {
    const { shared } = await accounts();
    expect(
      codeOf(
        await call('PUT', `/channel-accounts/branch-links/${b1}`, manager.token, {
          channelAccountIds: [],
          defaultChannelAccountId: null,
        }),
      ),
    ).toBe('403 PERMISSION_DENIED');
    expect(await lifecycleOf(shared)).toBe('active');
  });

  it('Manager: GET lists only accounts linked to B1, each with all its branch rows', async () => {
    const { onlyB1, shared, onlyB2 } = await accounts();
    const items: { channelAccountId: string; branches: { branchId: string }[] }[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor === null ? '?limit=100' : `?limit=100&cursor=${cursor}`;
      const reply = await call('GET', `/channel-accounts/branch-links${query}`);
      expect(reply.status).toBe(200);
      const page = channelBranchLinksSchema.parse(json(reply.text));
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);
    const ids = items.map((item) => item.channelAccountId);
    expect(ids).toContain(onlyB1);
    expect(ids).toContain(shared);
    expect(ids).not.toContain(onlyB2);
    expect(ids).not.toContain(foreignAccount);
    for (const item of items) expect(item.branches.map((b) => b.branchId)).toContain(b1);
    const sharedRows = items.find((item) => item.channelAccountId === shared)!.branches;
    expect(sharedRows.map((b) => b.branchId).sort()).toEqual([b1, b2].sort());
  });
});

describe('no escalation', () => {
  it('a custom role holding a system-only permission is 422 INVALID_GRANT on create and on edit', async () => {
    expect(SYSTEM_ONLY).toEqual(
      expect.arrayContaining(['channel.connect', 'customer.portal_code_view']),
    );
    const customId = uuidv7();
    await withTenant(tenantA, async (tx) => {
      await tx.insert(roles).values({ id: customId, tenantId: tenantA, name: `C ${customId}` });
      await tx.insert(rolePermissions).values({
        tenantId: tenantA,
        roleId: customId,
        permissionKey: 'chat.view',
        scope: 'branch',
      });
    });
    for (const permission of SYSTEM_ONLY) {
      const grants = [{ permission, scope: PERMISSION_CATALOGUE[permission].scopes[0] }];
      for (const actor of [manager, owner]) {
        expect(
          codeOf(await call('POST', '/roles', actor.token, { name: `E ${uuidv7()}`, grants })),
          `${permission} create`,
        ).toBe('422 INVALID_GRANT');
      }
      for (const actor of [manager, owner]) {
        expect(
          codeOf(
            await call('PATCH', `/roles/${customId}`, actor.token, {
              version: 1,
              grants: [{ permission: 'chat.view', scope: 'branch' }, ...grants],
            }),
          ),
          `${permission} edit`,
        ).toBe('422 INVALID_GRANT');
      }
    }
    const stored = await withTenant(tenantA, (tx) =>
      tx
        .select({ key: rolePermissions.permissionKey })
        .from(rolePermissions)
        .where(eq(rolePermissions.roleId, customId)),
    );
    expect(stored).toEqual([{ key: 'chat.view' }]);
  });

  it('assigning the Manager role: Manager at B1 201, at B2 404; without channel.connect 403', async () => {
    const staff = (actor: SignedIn, branchId: string) =>
      call('POST', '/users', actor.token, {
        fullName: 'Quan ly moi',
        phone: nextPhone(),
        assignments: [{ branchId, roleId: roleIds.manager }],
      });
    expect((await staff(manager, b1)).status).toBe(201);
    expect(codeOf(await staff(manager, b2))).toBe('404 NOT_FOUND');
    expect(codeOf(await staff(userManager, b1))).toBe('403 ROLE_ESCALATION');
  });
});

describe('revocation', () => {
  it('a Manager whose assignment is removed is refused with the same token (403)', async () => {
    expect((await call('GET', '/channel-accounts', revoked.token)).status).toBe(200);
    await withTenant(tenantA, (tx) =>
      tx
        .delete(userBranchRoles)
        .where(and(eq(userBranchRoles.userId, revoked.userId), eq(userBranchRoles.branchId, b1))),
    );
    expect(codeOf(await call('GET', '/channel-accounts', revoked.token))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(codeOf(await call('POST', '/channel-accounts', revoked.token, { branchId: b1 }))).toBe(
      '403 PERMISSION_DENIED',
    );
  });
});
