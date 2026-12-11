// S15-03b (ADR 0003 M9): GET/PUT /channel-accounts/branch-links over real HTTP guards and tenant
// hosts. Only Compose Postgres; no gateway and no external service.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { channelBranchLinksSchema, channelBranchLinksUpdateSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  codeOf,
  config,
  json,
  type Server,
  signedIn,
  type SignedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const HOST_A = `bl-a-${uuidv7()}.spa.localhost`;
const HOST_B = `bl-b-${uuidv7()}.spa.localhost`;
let server: Server;
let tenantA: string;
let tenantB: string;
let owner: SignedIn;
let manager: SignedIn;
let sale: SignedIn;
let ownerB: SignedIn;
let foreignAccount: string;
let foreignBranch: string;

function noSecrets(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    expect(['selfUid', 'sessionEnc', 'sessionKeyVersion', 'sendLimits']).not.toContain(key);
    noSecrets(child);
  }
}
async function call(method: string, path: string, token = owner.token, body?: unknown) {
  const reply = await send(server.port, method, `${HOST_A}:${server.port}`, path, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    lines: [['authorization', `Bearer ${token}`]],
  });
  expect(reply.headers['cache-control'], `${method} ${path}: ${reply.status}`).toBe('no-store');
  if (reply.status < 300 && reply.text) noSecrets(json(reply.text));
  return reply;
}
const put = (branchId: string, body: unknown, token = owner.token) =>
  call('PUT', `/channel-accounts/branch-links/${branchId}`, token, body);
async function branch(tenantId = tenantA) {
  const id = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.insert(branches).values({ id, tenantId, name: `Branch ${id}` }),
  );
  return id;
}
async function account(tenantId = tenantA, createdBy = owner.userId, branchId?: string) {
  const onBranch = branchId ?? (await branch(tenantId));
  const result = await withTenant(tenantId, (tx) =>
    createChannelAccount(
      tx,
      { tenantId, branchId: onBranch, kind: 'zalo_personal', createdBy },
      10,
    ),
  );
  if (!result.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  return { id: result.id, branchId: onBranch };
}
async function link(accountId: string, branchId: string) {
  await withTenant(tenantA, (tx) =>
    tx.execute(sql`
      INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id)
      VALUES (${tenantA}, ${accountId}, ${branchId})
    `),
  );
}
async function linksOf(accountId: string) {
  const rows = await withTenant(tenantA, (tx) =>
    tx.execute<{ branch_id: string; is_default: boolean }>(sql`
      SELECT branch_id, is_default FROM channel_account_branches
      WHERE channel_account_id = ${accountId} ORDER BY branch_id
    `),
  );
  return rows.rows;
}
async function audits(accountId: string) {
  const rows = await withTenant(tenantA, (tx) =>
    tx.execute<{ action: string; actor_id: string; before: unknown; after: unknown }>(sql`
      SELECT action, actor_id, before, after FROM audit_logs
      WHERE object_id = ${accountId} AND action = 'channel_account.branches_changed'
    `),
  );
  return rows.rows;
}
async function removeAccount(accountId: string) {
  expect((await call('DELETE', `/channel-accounts/${accountId}`)).status).toBe(204);
}

beforeAll(async () => {
  tenantA = await createTestTenant(`Branch links HTTP A ${uuidv7()}`);
  tenantB = await createTestTenant(`Branch links HTTP B ${uuidv7()}`);
  owner = await signedIn(tenantA, `Owner ${uuidv7()}`);
  manager = await signedIn(tenantA, `Manager ${uuidv7()}`);
  sale = await signedIn(tenantA, `Sale ${uuidv7()}`);
  ownerB = await signedIn(tenantB, `Owner B ${uuidv7()}`);
  for (const [tenantId, assignments] of [
    [
      tenantA,
      [
        [owner, 'owner'],
        [manager, 'manager'],
        [sale, 'sale'],
      ],
    ],
    [tenantB, [[ownerB, 'owner']]],
  ] as const) {
    await withTenant(tenantId, async (tx) => {
      const ids = await seedSystemRoles(tx, tenantId);
      for (const [user, role] of assignments) {
        await tx.insert(userBranchRoles).values({
          tenantId,
          userId: user.userId,
          roleId: ids[role],
          branchId: null,
        });
      }
    });
  }
  const foreign = await account(tenantB, ownerB.userId);
  foreignAccount = foreign.id;
  foreignBranch = foreign.branchId;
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
});
afterAll(async () => {
  try {
    await server?.app.close();
  } finally {
    await closeDatabase();
  }
});

describe('GET /channel-accounts/branch-links', () => {
  it('owner: every active account with all its branch rows; never another tenant', async () => {
    const x = await account();
    const b2 = await branch();
    await link(x.id, b2);
    const items: unknown[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor === null ? '?limit=100' : `?limit=100&cursor=${cursor}`;
      const reply = await call('GET', `/channel-accounts/branch-links${query}`);
      expect(reply.status).toBe(200);
      const page = channelBranchLinksSchema.parse(json(reply.text));
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(items).toContainEqual({
      channelAccountId: x.id,
      branches: [
        { branchId: x.branchId, isDefault: true },
        { branchId: b2, isDefault: false },
      ].sort((p, q) => (p.branchId < q.branchId ? -1 : 1)),
    });
    expect(JSON.stringify(items)).not.toContain(foreignAccount);
  });

  it('refuses a malformed query (400) and a branchId filter (strict query)', async () => {
    expect(codeOf(await call('GET', '/channel-accounts/branch-links?cursor=bad'))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await call('GET', `/channel-accounts/branch-links?branchId=${uuidv7()}`))).toBe(
      '400 BAD_REQUEST',
    );
  });

  // S15-03c: the system Manager holds channel.connect at branch (here at every branch, assigned
  // chain-wide): it reads the lists in its scope but never edits them (`all` only). Branch-scoped
  // cases: channel-connect-manager-http.test.ts.
  it.each(['manager', 'sale'] as const)(
    '%s: GET by scope, 403 PERMISSION_DENIED on PUT',
    async (who) => {
      const actor = who === 'manager' ? manager : sale;
      const x = await account();
      expect(codeOf(await call('GET', '/channel-accounts/branch-links', actor.token))).toBe(
        who === 'manager' ? '200' : '403 PERMISSION_DENIED',
      );
      const before = await linksOf(x.id);
      expect(
        codeOf(
          await put(
            x.branchId,
            { channelAccountIds: [], defaultChannelAccountId: null },
            actor.token,
          ),
        ),
      ).toBe('403 PERMISSION_DENIED');
      expect(await linksOf(x.id)).toEqual(before);
    },
  );
});

describe('PUT /channel-accounts/branch-links/:id', () => {
  it('owner adds a branch to X and makes it the default: one audit per changed account', async () => {
    const x = await account();
    const y = await account();
    const b2 = y.branchId; // Y is B2's default
    const reply = await put(b2, { channelAccountIds: [x.id, y.id], defaultChannelAccountId: x.id });
    expect(reply.status).toBe(200);
    expect(channelBranchLinksUpdateSchema.parse(json(reply.text))).toEqual({
      branchId: b2,
      channelAccountIds: [x.id, y.id].sort(),
      defaultChannelAccountId: x.id,
    });
    const sorted = [x.branchId, b2].sort();
    expect(await linksOf(x.id)).toEqual(sorted.map((id) => ({ branch_id: id, is_default: true })));
    expect(await linksOf(y.id)).toEqual([{ branch_id: b2, is_default: false }]);
    expect(await audits(x.id)).toEqual([
      {
        action: 'channel_account.branches_changed',
        actor_id: owner.userId,
        before: { branchIds: [x.branchId], defaultBranchIds: [x.branchId] },
        after: { branchIds: sorted, defaultBranchIds: sorted },
      },
    ]);
    expect(await audits(y.id)).toEqual([
      expect.objectContaining({
        before: { branchIds: [b2], defaultBranchIds: [b2] },
        after: { branchIds: [b2], defaultBranchIds: [] },
      }),
    ]);
  });

  it('the same set and default: 200, no write, no audit', async () => {
    const x = await account();
    const before = await linksOf(x.id);
    const reply = await put(x.branchId, {
      channelAccountIds: [x.id.toUpperCase()],
      defaultChannelAccountId: x.id,
    });
    expect(reply.status).toBe(200);
    expect(await linksOf(x.id)).toEqual(before);
    expect(await audits(x.id)).toEqual([]);
  });

  it('[] on a branch whose only link is a removed account: 200, the historic row kept', async () => {
    const x = await account();
    await removeAccount(x.id);
    const before = await linksOf(x.id);
    expect(before).toHaveLength(1);
    const reply = await put(x.branchId, { channelAccountIds: [], defaultChannelAccountId: null });
    expect(reply.status).toBe(200);
    expect(await linksOf(x.id)).toEqual(before);
    expect(await audits(x.id)).toEqual([]);
  });

  it('refuses: tenant B branch, random id (404); archived (409); bad accounts (404)', async () => {
    const x = await account();
    const body = { channelAccountIds: [x.id], defaultChannelAccountId: null };
    expect(codeOf(await put(foreignBranch, body))).toBe('404 NOT_FOUND');
    expect(codeOf(await put(uuidv7(), body))).toBe('404 NOT_FOUND');
    const archived = await branch();
    await withTenant(tenantA, (tx) =>
      tx.execute(
        sql`UPDATE branches SET status = 'archived', archived_at = now() WHERE id = ${archived}`,
      ),
    );
    expect(codeOf(await put(archived, body))).toBe('409 BRANCH_ARCHIVED');
    const removed = await account();
    await removeAccount(removed.id);
    const before = await linksOf(x.id);
    for (const id of [removed.id, foreignAccount, uuidv7()]) {
      expect(
        codeOf(
          await put(x.branchId, { channelAccountIds: [x.id, id], defaultChannelAccountId: null }),
        ),
      ).toBe('404 NOT_FOUND');
    }
    expect(await linksOf(x.id)).toEqual(before);
    expect(await audits(x.id)).toEqual([]);
  });

  it('a default outside the list: 422; dropping the last branch of X: 409', async () => {
    const x = await account();
    const y = await account();
    const before = await linksOf(x.id);
    expect(
      codeOf(await put(x.branchId, { channelAccountIds: [x.id], defaultChannelAccountId: y.id })),
    ).toBe('422 CHANNEL_DEFAULT_INVALID');
    expect(
      codeOf(await put(x.branchId, { channelAccountIds: [], defaultChannelAccountId: null })),
    ).toBe('409 CHANNEL_ACCOUNT_NEEDS_BRANCH');
    expect(await linksOf(x.id)).toEqual(before);
    expect(await audits(x.id)).toEqual([]);
  });

  it('a link to an archived branch does not count: dropping the last active branch is 409', async () => {
    const x = await account();
    const archived = await branch();
    await link(x.id, archived);
    await withTenant(tenantA, (tx) =>
      tx.execute(
        sql`UPDATE branches SET status = 'archived', archived_at = now() WHERE id = ${archived}`,
      ),
    );
    const before = await linksOf(x.id);
    expect(before).toHaveLength(2);
    expect(
      codeOf(await put(x.branchId, { channelAccountIds: [], defaultChannelAccountId: null })),
    ).toBe('409 CHANNEL_ACCOUNT_NEEDS_BRANCH');
    expect(await linksOf(x.id)).toEqual(before);
    expect(await audits(x.id)).toEqual([]);
  });

  it('refuses duplicate (any case) and malformed ids, and a bad path id (400)', async () => {
    const x = await account();
    for (const body of [
      { channelAccountIds: [x.id, x.id.toUpperCase()], defaultChannelAccountId: null },
      { channelAccountIds: ['not-a-uuid'], defaultChannelAccountId: null },
      { channelAccountIds: [x.id], defaultChannelAccountId: 'x' },
      { channelAccountIds: [x.id] },
      { channelAccountIds: [x.id], defaultChannelAccountId: null, extra: 1 },
      {
        channelAccountIds: Array.from({ length: 101 }, () => uuidv7()),
        defaultChannelAccountId: null,
      },
    ]) {
      expect(codeOf(await put(x.branchId, body))).toBe('400 BAD_REQUEST');
    }
    expect(
      codeOf(await put('not-a-uuid', { channelAccountIds: [], defaultChannelAccountId: null })),
    ).toBe('400 BAD_REQUEST');
  });

  it('a concurrent edit and removal of the same account both settle (never 40P01)', async () => {
    for (let round = 0; round < 5; round += 1) {
      const x = await account();
      const b2 = await branch();
      await link(x.id, b2);
      const [edit, removal] = await Promise.all([
        put(x.branchId, { channelAccountIds: [], defaultChannelAccountId: null }),
        call('DELETE', `/channel-accounts/${x.id}`),
      ]);
      expect(edit.status, edit.text).toBe(200);
      expect(removal.status, removal.text).toBe(204);
      expect(edit.text).not.toContain('40P01');
    }
  });
});
