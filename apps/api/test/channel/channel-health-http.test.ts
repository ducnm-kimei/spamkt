// S2-12b: scoped health/status HTTP contracts and tenant isolation (Compose only).
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { channelHealthListSchema, channelStatusListSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { onGatewayConnection } from '../support/db.js';
import { send } from '../support/http.js';
import {
  codeOf,
  config,
  json,
  signedIn,
  type Server,
  type SignedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const hostA = `health-a-${uuidv7()}.spa.localhost`;
const hostB = `health-b-${uuidv7()}.spa.localhost`;
const selfUid = `health-uid-${uuidv7()}`;
const phone = `+8498${String(Date.now()).slice(-7)}`;
let server: Server;
let ta: string;
let tb: string;
let actors: Record<string, SignedIn>;
let ids: { q1: string; q2: string; a1: string; a2: string; foreign: string };

async function account(tenantId: string, branchId: string, userId: string) {
  const made = await withTenant(tenantId, (tx) =>
    createChannelAccount(
      tx,
      {
        tenantId,
        branchId,
        kind: 'zalo_personal',
        createdBy: userId,
      },
      10,
    ),
  );
  if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  return made.id;
}
async function call(path: string, actor: SignedIn, host = hostA) {
  return send(server.port, 'GET', `${host}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actor.token}`]],
  });
}
async function post(path: string, actor: SignedIn, branchId = ids.q1) {
  return send(server.port, 'POST', `${hostA}:${server.port}`, path, {
    body: JSON.stringify({ branchId }),
    lines: [['authorization', `Bearer ${actor.token}`]],
  });
}
function scrub(text: string) {
  for (const value of [selfUid, phone, 'selfUid', 'sessionEnc', 'sendLimits', 'session_']) {
    expect(text).not.toContain(value);
  }
}

beforeAll(async () => {
  ta = await createTestTenant(`Health A ${uuidv7()}`);
  tb = await createTestTenant(`Health B ${uuidv7()}`);
  const names = ['owner', 'manager', 'sale', 'technician', 'doctor', 'custom', 'ownerB'];
  actors = Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [
        name,
        await signedIn(name === 'ownerB' ? tb : ta, `${name} ${uuidv7()}`),
      ]),
    ),
  );
  const branch = async (tenantId: string, name: string) => {
    const id = uuidv7();
    await withTenant(tenantId, (tx) => tx.insert(branches).values({ id, tenantId, name }));
    return id;
  };
  const [q1, q2, qb] = await Promise.all([
    branch(ta, 'Health q1'),
    branch(ta, 'Health q2'),
    branch(tb, 'Health foreign'),
  ]);
  for (const [tenantId, roleRows] of [
    [
      ta,
      [
        ['owner', null],
        ['manager', q1],
        ['sale', q1],
        ['technician', q2],
        ['doctor', null],
        ['custom', null],
      ],
    ],
    [tb, [['ownerB', null]]],
  ] as const) {
    await withTenant(tenantId, async (tx) => {
      const roleIds = await seedSystemRoles(tx, tenantId);
      const customId = uuidv7();
      if (tenantId === ta) {
        await tx
          .insert(roles)
          .values({ id: customId, tenantId, name: `Health custom ${customId}` });
        await tx.insert(rolePermissions).values({
          tenantId,
          roleId: customId,
          permissionKey: 'customer.view',
          scope: 'assigned',
        });
      }
      for (const [key, branchId] of roleRows) {
        if (key === 'custom') {
          await tx
            .insert(userBranchRoles)
            .values({ tenantId, userId: actors.custom!.userId, roleId: customId, branchId: q1 });
          continue;
        }
        const role = key === 'ownerB' ? 'owner' : key;
        await tx.insert(userBranchRoles).values({
          tenantId,
          userId: actors[key]!.userId,
          roleId: roleIds[role as keyof typeof roleIds],
          branchId,
        });
      }
    });
  }
  const a1 = await account(ta, q1, actors.owner!.userId);
  const a2 = await account(ta, q2, actors.owner!.userId);
  const foreign = await account(tb, qb, actors.ownerB!.userId);
  await withTenant(ta, async (tx) => {
    await tx.execute(
      sql`UPDATE channel_accounts SET session_state = 'connected', status_changed_at = now(), last_probe_at = now() WHERE id = ${a1}`,
    );
    await tx.execute(
      sql`UPDATE channel_accounts SET session_state = 'taken_over', status_changed_at = now() WHERE id = ${a2}`,
    );
    await tx.execute(sql`UPDATE branches SET phone_e164 = ${phone} WHERE id = ${q1}`);
    await tx.execute(sql`INSERT INTO channel_account_status_events (id, tenant_id, channel_account_id, from_state, to_state, at)
      VALUES (${uuidv7()}, ${ta}, ${a1}, 'connected', 'disconnected', now() - interval '1 hour'),
             (${uuidv7()}, ${ta}, ${a1}, 'connected', 'blocked', now() - interval '2 hours'),
             (${uuidv7()}, ${ta}, ${a1}, 'connected', 'disconnected', now() - interval '25 hours')`);
  });
  // spa_gateway is the only role that writes self_uid; RLS needs the tenant in the same transaction.
  await onGatewayConnection(async (query) => {
    await query('BEGIN');
    try {
      await query("SELECT set_config('app.tenant_id', $1, true)", [ta]);
      await query('UPDATE channel_accounts SET self_uid = $1 WHERE id = $2', [selfUid, a1]);
      await query('COMMIT');
    } catch (error) {
      await query('ROLLBACK');
      throw error;
    }
  });
  ids = { q1, q2, a1, a2, foreign };
  const app = await createApp(config, createLogger('warn', { write: () => undefined }), [], {
    tenantResolver: {
      resolve: async (req) =>
        (req.headers.host ?? '').startsWith(hostA)
          ? ta
          : (req.headers.host ?? '').startsWith(hostB)
            ? tb
            : (() => {
                throw new Error('UNKNOWN_TEST_HOST');
              })(),
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('GET /channel-accounts/health', () => {
  it('scopes rows, validates query and denies roles without channel.view', async () => {
    const owner = await call('/channel-accounts/health', actors.owner!);
    expect(owner.status).toBe(200);
    const body = channelHealthListSchema.parse(json(owner.text));
    expect(body.items.map((item) => item.id).sort()).toEqual([ids.a1, ids.a2].sort());
    const manager = await call('/channel-accounts/health', actors.manager!);
    expect(manager.status).toBe(200);
    expect(channelHealthListSchema.parse(json(manager.text)).items.map((item) => item.id)).toEqual([
      ids.a1,
    ]);
    const filtered = await call(`/channel-accounts/health?branchIds=${ids.q2}`, actors.manager!);
    expect(filtered.status).toBe(200);
    expect(channelHealthListSchema.parse(json(filtered.text)).items).toEqual([]);
    for (const key of ['sale', 'technician', 'doctor', 'custom']) {
      expect(codeOf(await call('/channel-accounts/health', actors[key]!))).toBe(
        '403 PERMISSION_DENIED',
      );
    }
    for (const reply of [owner, manager, filtered]) expect(reply.text).not.toContain(ids.foreign);
    expect(codeOf(await call('/channel-accounts/health?limit=0', actors.owner!))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await call('/channel-accounts/health?unknown=1', actors.owner!))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await call('/channel-accounts/health?branchIds=abc', actors.owner!))).toBe(
      '400 INVALID_BRANCH_FILTER',
    );
    expect(
      channelHealthListSchema.parse(json(owner.text)).items.find((item) => item.id === ids.a1)
        ?.drops24h,
    ).toBe(2);
    scrub(owner.text);
  });
  it('sends no-store for permitted and denied replies', async () => {
    const replies = [
      await call('/channel-accounts/health', actors.owner!),
      await call('/channel-accounts/health', actors.sale!),
    ];
    expect(replies.map((reply) => reply.status)).toEqual([200, 403]);
    for (const reply of replies) expect(reply.headers['cache-control']).toBe('no-store');
  });
  // S15-03c: the Quản lý system role connects at branch only (ADR 0003 M9); channel.view never
  // grants connect.
  it('keeps connect to system roles in their scope: manager outside q1 404, sale 403', async () => {
    expect(codeOf(await post('/channel-accounts', actors.manager!, ids.q2))).toBe('404 NOT_FOUND');
    expect(codeOf(await post('/channel-accounts', actors.sale!))).toBe('403 PERMISSION_DENIED');
  });
});

describe('GET /channel-accounts/status', () => {
  it('resolves chat visibility and returns only availability fields', async () => {
    for (const key of ['owner', 'doctor']) {
      const response = await call('/channel-accounts/status', actors[key]!);
      expect(response.status).toBe(200);
      const body = channelStatusListSchema.parse(json(response.text));
      expect(body.items).toHaveLength(2);
      expect(body.items.find((item) => item.branchId === ids.q1)?.status).toBe('ok');
      expect(body.items.find((item) => item.branchId === ids.q2)?.status).toBe('degraded');
      for (const item of body.items)
        expect(Object.keys(item).sort()).toEqual([
          'branchId',
          'branchName',
          'channelAccountId',
          'status',
        ]);
      expect(response.text).not.toContain(ids.foreign);
      scrub(response.text);
    }
    for (const [key, branchId] of [
      ['manager', ids.q1],
      ['sale', ids.q1],
      ['technician', ids.q2],
    ] as const) {
      const response = await call('/channel-accounts/status', actors[key]!);
      expect(response.status).toBe(200);
      expect(
        channelStatusListSchema.parse(json(response.text)).items.map((item) => item.branchId),
      ).toEqual([branchId]);
      expect(response.text).not.toContain(ids.foreign);
    }
    expect(codeOf(await call('/channel-accounts/status', actors.custom!))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(codeOf(await call('/channel-accounts/status?limit=0', actors.owner!))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await call('/channel-accounts/status?branchIds=abc', actors.owner!))).toBe(
      '400 INVALID_BRANCH_FILTER',
    );
  });
  it('shows tenant B its own account only on host B', async () => {
    const reply = await call('/channel-accounts/status', actors.ownerB!, hostB);
    expect(reply.status).toBe(200);
    expect(
      channelStatusListSchema.parse(json(reply.text)).items.map((item) => item.channelAccountId),
    ).toEqual([ids.foreign]);
  });
  it('sends no-store for permitted and denied replies', async () => {
    const replies = [
      await call('/channel-accounts/status', actors.owner!),
      await call('/channel-accounts/status', actors.custom!),
    ];
    expect(replies.map((reply) => reply.status)).toEqual([200, 403]);
    for (const reply of replies) expect(reply.headers['cache-control']).toBe('no-store');
  });
});
