// S26-02c: avatarUrl on the conversation list and detail over HTTP (Compose only). A stored copy
// answers a 5-minute signed storage URL, anything else null; never the Zalo source URL or the key.
// Permissions are the inbox's own (403 / 404), tenants never share a copy, one statement per page.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { conversationDetailSchema, conversationListSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { InboxService } from '../../src/modules/chat/inbox.service.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { MediaStorage } from '../../src/platform/storage/media-storage.js';
import { countStatements } from '../support/count-statements.js';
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

const hostA = `inbox-av-a-${uuidv7()}.spa.localhost`;
const hostB = `inbox-av-b-${uuidv7()}.spa.localhost`;
const storageConfig = config.storage;
if (storageConfig === undefined) throw new Error('inbox avatar tests require storage config');
const signer = new MediaStorage(storageConfig, 'test');
const hash = () => uuidv7().replaceAll('-', '');
const SOURCE = (name: string) => `https://s120-ava-talk.zadn.vn/a/${name}.jpg`;
const FORBIDDEN = [
  'zdn',
  'zadn',
  'dlmd',
  'dlfl',
  'source_url',
  'sourceUrl',
  'storage_key',
  'storageKey',
  'tenants/',
];

const bodies: string[] = [];
let server: Server;
let ta: string;
let tb: string;
let owner: SignedIn;
let manager: SignedIn;
let noChat: SignedIn;
let ownerB: SignedIn;
let accountA1: string;
let accountA2: string;
let accountQ2: string;
let accountBulk: string;
let c: Record<
  'stored' | 'noRow' | 'nullKey' | 'refreshing' | 'group' | 'otherAccount' | 'q2' | 'foreign',
  string
>;

async function branch(tenantId: string, name: string) {
  const id = uuidv7();
  await withTenant(tenantId, (tx) => tx.insert(branches).values({ id, tenantId, name }));
  return id;
}
async function account(tenantId: string, branchId: string, userId: string) {
  const made = await withTenant(tenantId, (tx) =>
    createChannelAccount(tx, { tenantId, branchId, kind: 'zalo_personal', createdBy: userId }, 10),
  );
  if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  return made.id;
}
async function conversation(
  tenantId: string,
  branchId: string,
  accountId: string,
  threadType: 'user' | 'group',
  threadId: string,
) {
  const id = uuidv7();
  const customerId = threadType === 'user' ? uuidv7() : null;
  await withTenant(tenantId, async (tx) => {
    if (customerId !== null)
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, display_name)
        VALUES (${customerId}, ${tenantId}, 'zalo', ${`Khách ${threadId}`})`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, title, status, status_at, last_message_at)
      VALUES (${id}, ${tenantId}, ${branchId}, ${accountId}, ${customerId}, ${threadType},
        ${threadId}, ${threadType === 'group' ? `Nhóm ${threadId}` : null}, 'new', now(), now())`);
  });
  return id;
}
type Seed = { stored?: boolean; status?: 'pending' | 'stored' | 'failed' };
/** One channel_avatars row as the S26-01 gateway writes it, then the S26-02b worker's result. */
async function avatar(
  tenantId: string,
  accountId: string,
  kind: 'user' | 'group',
  externalId: string,
  { stored = true, status = 'stored' }: Seed = {},
) {
  const id = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO channel_avatars
      (tenant_id, id, channel_account_id, kind, external_id, source_url)
      VALUES (${tenantId}, ${id}, ${accountId}, ${kind}, ${externalId}, ${SOURCE(externalId)})`);
    if (stored) {
      const key = signer.avatarKey(tenantId, accountId, kind, externalId, hash());
      await tx.execute(sql`UPDATE channel_avatars SET storage_key = ${key},
        mime_type = 'image/webp', status = ${status}, fetched_at = now() WHERE id = ${id}`);
    }
  });
}
async function get(path: string, actor: SignedIn, host = hostA) {
  const reply = await send(server.port, 'GET', `${host}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actor.token}`]],
  });
  bodies.push(reply.text);
  return reply;
}
const listOf = async (actor: SignedIn, query = '', host = hostA) => {
  const reply = await get(`/conversations${query}`, actor, host);
  expect(reply.status).toBe(200);
  return conversationListSchema.parse(json(reply.text)).items;
};
const detailOf = async (id: string, actor: SignedIn, host = hostA) => {
  const reply = await get(`/conversations/${id}`, actor, host);
  expect(reply.status).toBe(200);
  return conversationDetailSchema.parse(json(reply.text));
};
const THREADS = {
  stored: 'uid-stored',
  noRow: 'uid-no-row',
  nullKey: 'uid-null-key',
  refreshing: 'uid-refreshing',
  group: 'grp-stored',
  otherAccount: 'uid-stored',
  q2: 'uid-q2',
  foreign: 'uid-stored',
} as const;
const SIGNED = /X-Amz-Expires=300/;

beforeAll(async () => {
  ta = await createTestTenant(`Inbox avatar A ${uuidv7()}`);
  tb = await createTestTenant(`Inbox avatar B ${uuidv7()}`);
  [owner, manager, noChat] = (await Promise.all(
    ['owner', 'manager', 'nochat'].map((name) => signedIn(ta, `${name} ${uuidv7()}`)),
  )) as [SignedIn, SignedIn, SignedIn];
  ownerB = await signedIn(tb, `ownerB ${uuidv7()}`);
  const [q1, q2, q3, qb] = await Promise.all([
    branch(ta, 'Avatar q1'),
    branch(ta, 'Avatar q2'),
    branch(ta, 'Avatar bulk'),
    branch(tb, 'Avatar foreign'),
  ]);
  await withTenant(ta, async (tx) => {
    const roleIds = await seedSystemRoles(tx, ta);
    const customId = uuidv7();
    await tx
      .insert(roles)
      .values({ id: customId, tenantId: ta, name: `Avatar custom ${customId}` });
    await tx.insert(rolePermissions).values({
      tenantId: ta,
      roleId: customId,
      permissionKey: 'customer.view',
      scope: 'assigned',
    });
    await tx.insert(userBranchRoles).values([
      { tenantId: ta, userId: owner.userId, roleId: roleIds.owner, branchId: null },
      { tenantId: ta, userId: manager.userId, roleId: roleIds.manager, branchId: q1 },
      { tenantId: ta, userId: noChat.userId, roleId: customId, branchId: q1 },
    ]);
  });
  await withTenant(tb, async (tx) => {
    const roleIds = await seedSystemRoles(tx, tb);
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: tb, userId: ownerB.userId, roleId: roleIds.owner, branchId: null });
  });
  accountA1 = await account(ta, q1, owner.userId);
  accountA2 = await account(ta, q1, owner.userId);
  accountQ2 = await account(ta, q2, owner.userId);
  accountBulk = await account(ta, q3, owner.userId);
  const accountB = await account(tb, qb, ownerB.userId);
  c = {
    stored: await conversation(ta, q1, accountA1, 'user', THREADS.stored),
    noRow: await conversation(ta, q1, accountA1, 'user', THREADS.noRow),
    nullKey: await conversation(ta, q1, accountA1, 'user', THREADS.nullKey),
    refreshing: await conversation(ta, q1, accountA1, 'user', THREADS.refreshing),
    group: await conversation(ta, q1, accountA1, 'group', THREADS.group),
    // The same Zalo uid on another account of the tenant: never matched.
    otherAccount: await conversation(ta, q1, accountA2, 'user', THREADS.otherAccount),
    q2: await conversation(ta, q2, accountQ2, 'user', THREADS.q2),
    // The same uid in another tenant: never matched.
    foreign: await conversation(tb, qb, accountB, 'user', THREADS.foreign),
  };
  await avatar(ta, accountA1, 'user', THREADS.stored);
  await avatar(ta, accountA1, 'user', THREADS.nullKey, { stored: false });
  // A refresh in flight: the new source reset the state, the old copy stays visible.
  await avatar(ta, accountA1, 'user', THREADS.refreshing, { status: 'pending' });
  await avatar(ta, accountA1, 'group', THREADS.group);
  await avatar(ta, accountQ2, 'user', THREADS.q2);
  // Only the first account has the copy of uid-stored; the other account and tenant B have none.
  // 40 group threads, each with a stored copy, for the statement count.
  await withTenant(ta, async (tx) => {
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        thread_type, thread_id, title, status, status_at, last_message_at)
      SELECT gen_random_uuid(), ${ta}::uuid, ${q3}::uuid, ${accountBulk}::uuid, 'group',
        'bulk-' || g, 'Nhóm ' || g, 'new', now(), now() - g * interval '1 second'
      FROM generate_series(1, 40) g`);
  });
  for (let g = 1; g <= 40; g++) await avatar(ta, accountBulk, 'group', `bulk-${g}`);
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
}, 120_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('avatarUrl on GET /conversations and GET /conversations/:id (S26-02c)', () => {
  it.each(['stored', 'group', 'refreshing'] as const)(
    'signs the stored copy of the %s conversation in the list and the detail',
    async (key) => {
      const item = (await listOf(owner)).find((i) => i.id === c[key])!;
      for (const url of [item.avatarUrl, (await detailOf(c[key], owner)).avatarUrl]) {
        expect(url).toMatch(SIGNED);
        expect(url).toContain('image%2Fwebp');
        expect(url!.startsWith(new URL(storageConfig.publicEndpoint).origin)).toBe(true);
        expect(url).toContain(`/tenants/${ta}/avatars/`);
      }
    },
  );

  it.each(['noRow', 'nullKey', 'otherAccount'] as const)(
    'answers null for the %s conversation in the list and the detail',
    async (key) => {
      const item = (await listOf(owner)).find((i) => i.id === c[key])!;
      expect(item.avatarUrl).toBeNull();
      expect((await detailOf(c[key], owner)).avatarUrl).toBeNull();
    },
  );

  it('answers null for the same uid in another tenant, whose own list never shows tenant A copies', async () => {
    expect((await listOf(ownerB, '', hostB)).map((i) => [i.id, i.avatarUrl])).toEqual([
      [c.foreign, null],
    ]);
    expect((await detailOf(c.foreign, ownerB, hostB)).avatarUrl).toBeNull();
  });

  it('lets a role with chat.view in scope see the URL, 403 without chat.view, 404 out of scope', async () => {
    expect((await detailOf(c.stored, manager)).avatarUrl).toMatch(SIGNED);
    expect((await listOf(manager)).find((i) => i.id === c.stored)?.avatarUrl).toMatch(SIGNED);
    expect((await get('/conversations', noChat)).status).toBe(403);
    expect((await get(`/conversations/${c.stored}`, noChat)).status).toBe(403);
    const outOfScope = await get(`/conversations/${c.q2}`, manager);
    expect(outOfScope.status).toBe(404);
    expect((await listOf(manager)).some((i) => i.id === c.q2)).toBe(false);
    // Another tenant's id answers like an unknown id.
    const foreign = await get(`/conversations/${c.foreign}`, owner);
    const unknown = await get(`/conversations/${uuidv7()}`, owner);
    expect(foreign.status).toBe(404);
    expect(codeOf(foreign)).toBe(codeOf(unknown));
    expect(outOfScope.text).not.toContain('avatarUrl');
    expect(foreign.text).not.toContain('avatarUrl');
  });

  it('keeps the statements on channel_avatars flat from 1 to 30 listed rows', async () => {
    const page = (limit: number) => async () => {
      const items = await listOf(owner, `?channelAccountId=${accountBulk}&limit=${limit}`);
      expect(items).toHaveLength(limit);
      expect(items.every((i) => i.avatarUrl !== null)).toBe(true);
    };
    const one = await countStatements(/channel_avatars/, page(1));
    const thirty = await countStatements(/channel_avatars/, page(30));
    expect(one).toBeLessThanOrEqual(1);
    expect(thirty).toBe(one);
  });

  it('never leaks the Zalo URL, a storage key or a provider host outside avatarUrl', () => {
    expect(bodies.length).toBeGreaterThan(5);
    const origin = new URL(storageConfig.publicEndpoint).origin;
    for (const text of bodies) {
      const urls = [...text.matchAll(/"avatarUrl":"([^"]+)"/g)].map((m) => m[1]!);
      for (const url of urls) expect(url.startsWith(origin)).toBe(true);
      const rest = text.replace(/"avatarUrl":(?:"[^"]*"|null)/g, '');
      for (const word of FORBIDDEN) expect(rest).not.toContain(word);
    }
  });

  it('answers null everywhere, without throwing, when storage is not configured', async () => {
    const unconfigured = new InboxService(new AuditWriter(), null);
    const actor = { tenantId: ta, userId: owner.userId };
    const page = await unconfigured.list(actor, undefined, {});
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.every((i) => i.avatarUrl === null)).toBe(true);
    expect((await unconfigured.detail(actor, c.stored)).avatarUrl).toBeNull();
  });
});
