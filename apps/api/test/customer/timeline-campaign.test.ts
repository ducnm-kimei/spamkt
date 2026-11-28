// S7-13a: the `campaign` timeline kind over real HTTP: sent/failed recipients of every profile of
// the lineage, the campaign name only with campaign.create/approve over its branch, no content.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { type Permission } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { config, json, type Server, type SignedIn, signedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Key = 'plain' | 'createA1' | 'approveA2' | 'createA2' | 'createOnly' | 'scoped' | 'tenantB';
const host = { a: `tl-camp-a-${uuidv7()}.spa.localhost`, b: `tl-camp-b-${uuidv7()}.spa.localhost` };
let server: Server;
let ta: string;
let tb: string;
let a1: string;
let a2: string;
let actors: Record<Key, SignedIn>;
let customerK: string;
let customerB: string;
let sentId: string;
let failedId: string;
let mergedSentId: string;
const uuid = () => uuidv7();
const call = (key: Key, path: string) =>
  send(server.port, 'GET', `${key === 'tenantB' ? host.b : host.a}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
  });
type Item = { kind: string; id: string; at: string; campaignName: string | null; status: string };
const timeline = async (key: Key, query = 'kinds=campaign') => {
  const r = await call(key, `/customers/${customerK}/timeline?${query}`);
  expect(r.status, r.text).toBe(200);
  return json(r.text) as { items: Item[]; nextCursor: string | null };
};

async function grant(
  tenantId: string,
  userId: string,
  branchId: string | null,
  grants: [Permission, 'all' | 'branch' | 'assigned' | 'own'][],
) {
  await withTenant(tenantId, async (tx) => {
    const roleId = uuid();
    await tx.insert(roles).values({ id: roleId, tenantId, name: `Test ${roleId}` });
    await tx
      .insert(rolePermissions)
      .values(grants.map(([permissionKey, scope]) => ({ tenantId, roleId, permissionKey, scope })));
    await tx.insert(userBranchRoles).values({ tenantId, userId, roleId, branchId });
  });
}

/** One campaign in `branch` and one recipient per row; returns the recipient ids in order. */
async function seedCampaign(
  tenantId: string,
  branch: string,
  creator: string,
  name: string,
  recipients: [string, string, string][], // [customer, status, timing sql]
) {
  const [account, segment, campaign] = [uuid(), uuid(), uuid()];
  return asOwnerTenant(tenantId, async (c) => {
    await c.query(
      `INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, lifecycle, desired_state)
       VALUES ($1, $2, $3, 'zalo_personal', 'active', 'running')`,
      [account, tenantId, branch],
    );
    await c.query(
      `INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by)
       VALUES ($1, $2, $3, 'S', '{}'::jsonb, 1, $4)`,
      [segment, tenantId, branch, creator],
    );
    const ids: string[] = [];
    for (const [customer, status, times] of recipients) {
      const [id, conversation] = [uuid(), uuid()];
      ids.push(id);
      // one campaign (same name) per recipient: broadcast rows are unique per (campaign, customer)
      const rowCampaign = ids.length === 1 ? campaign : uuid();
      await c.query(
        `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, name, segment_id, template, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'Secret body', $7)`,
        [rowCampaign, tenantId, branch, account, name, segment, creator],
      );
      await c.query(
        `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
           thread_type, thread_id, status, status_at, last_message_at)
         VALUES ($1, $2, $3, $4, $5, 'user', $6, 'open', now(), now())`,
        [conversation, tenantId, branch, account, customer, `thr-${uuid()}`],
      );
      await c.query(
        `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
           conversation_id, status, reason_code, queued_at, decided_at, message_id, message_sent_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${times})`,
        [
          id,
          tenantId,
          rowCampaign,
          account,
          customer,
          conversation,
          status,
          status === 'failed' || status === 'skipped' ? 'not_connected' : null,
        ],
      );
    }
    return ids;
  });
}

beforeAll(async () => {
  ta = await createTestTenant();
  tb = await createTestTenant();
  const keys: Key[] = [
    'plain',
    'createA1',
    'approveA2',
    'createA2',
    'createOnly',
    'scoped',
    'tenantB',
  ];
  actors = Object.fromEntries(
    await Promise.all(
      keys.map(async (key) => [
        key,
        await signedIn(key === 'tenantB' ? tb : ta, `Timeline campaign ${key}`),
      ]),
    ),
  ) as Record<Key, SignedIn>;
  [a1, a2] = [uuid(), uuid()];
  const [merged, other] = [uuid(), uuid()];
  customerK = uuid();
  customerB = uuid();
  const bBranch = uuid();
  await withTenant(ta, async (tx) => {
    await tx.insert(branches).values([
      { id: a1, tenantId: ta, name: 'A1' },
      { id: a2, tenantId: ta, name: 'A2' },
    ]);
    await seedSystemRoles(tx, ta);
    for (const [id, name, branch] of [
      [customerK, 'Khach K', a1],
      [other, 'Khach khac', a2],
    ] as const) {
      await tx.execute(
        sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name) VALUES (${id}, ${ta}, ${branch}, 'manual', ${name})`,
      );
    }
    await tx.execute(
      sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name, merged_into_id, merged_at) VALUES (${merged}, ${ta}, ${a1}, 'manual', 'Khach M', ${customerK}, now())`,
    );
  });
  await withTenant(tb, async (tx) => {
    await tx.insert(branches).values({ id: bBranch, tenantId: tb, name: 'B' });
    const system = await seedSystemRoles(tx, tb);
    await tx.insert(userBranchRoles).values({
      tenantId: tb,
      userId: actors.tenantB.userId,
      roleId: system.owner,
      branchId: null,
    });
    await tx.execute(
      sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name) VALUES (${customerB}, ${tb}, ${bBranch}, 'manual', 'Khach B')`,
    );
  });
  const creator = actors.plain.userId;
  const sent = (t: string) =>
    `now() - interval '${t}', now() - interval '${t}', gen_random_uuid(), now() - interval '${t}'`;
  const [s1, f1] = await seedCampaign(ta, a1, creator, 'Khuyen mai 0912345678', [
    [customerK, 'sent', sent('3 hours')],
    [customerK, 'failed', `now() - interval '2 hours', now() - interval '1 hour', NULL, NULL`],
    [customerK, 'skipped', 'NULL, now(), NULL, NULL'],
    [customerK, 'queued', 'now(), NULL, NULL, NULL'],
    [customerK, 'pending', 'NULL, NULL, NULL, NULL'],
  ]);
  const [m1] = await seedCampaign(ta, a2, creator, 'Chien dich A2', [
    [merged, 'sent', sent('4 hours')],
  ]);
  [sentId, failedId, mergedSentId] = [s1!, f1!, m1!];
  await grant(ta, actors.plain.userId, null, [['customer.view', 'all']]);
  await grant(ta, actors.createA1.userId, a1, [
    ['customer.view', 'all'],
    ['campaign.create', 'branch'],
  ]);
  await grant(ta, actors.approveA2.userId, a2, [
    ['customer.view', 'all'],
    ['campaign.approve', 'branch'],
  ]);
  await grant(ta, actors.createA2.userId, a2, [
    ['customer.view', 'all'],
    ['campaign.create', 'branch'],
  ]);
  await grant(ta, actors.createOnly.userId, null, [['campaign.create', 'all']]);
  await grant(ta, actors.scoped.userId, a2, [['customer.view', 'branch']]);
  await seedCampaign(tb, bBranch, actors.tenantB.userId, 'Campaign B', [
    [customerB, 'sent', `now(), now(), gen_random_uuid(), now()`],
  ]);
  const app = await createApp(config, createLogger('debug', { write: () => undefined }), [], {
    tenantResolver: {
      resolve: async (req) => ((req.headers.host ?? '').startsWith('tl-camp-b') ? tb : ta),
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('campaign timeline HTTP', () => {
  it('lists sent and failed of the whole lineage, newest first, names hidden without a permission', async () => {
    const { items, nextCursor } = await timeline('plain');
    expect(nextCursor).toBeNull();
    // failed (decided 1h ago), sent (3h ago), merged profile's sent (4h ago)
    expect(items.map((i) => [i.id, i.status])).toEqual([
      [failedId, 'failed'],
      [sentId, 'sent'],
      [mergedSentId, 'sent'],
    ]);
    expect(items.every((i) => i.campaignName === null)).toBe(true);
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual(['at', 'campaignName', 'id', 'kind', 'status']);
    }
    expect(items[0]!.at < items[1]!.at).toBe(false);
  });

  it('names a campaign only for create/approve over its own branch, phones masked', async () => {
    const byId = (items: Item[]) => Object.fromEntries(items.map((i) => [i.id, i.campaignName]));
    const create = await timeline('createA1');
    expect(byId(create.items)[sentId]).toBeTruthy();
    expect(byId(create.items)[sentId]).not.toContain('0912345678');
    expect(byId(create.items)[mergedSentId]).toBeNull();
    const approve = await timeline('approveA2');
    expect(byId(approve.items)[mergedSentId]).toBe('Chien dich A2');
    expect(byId(approve.items)[sentId]).toBeNull();
    const other = await timeline('createA2');
    expect(byId(other.items)[sentId]).toBeNull();
    expect(byId(other.items)[mergedSentId]).toBe('Chien dich A2');
  });

  it('never exposes skipped, queued, pending, reasons, bodies or campaign ids', async () => {
    const r = await call('createA1', `/customers/${customerK}/timeline?kinds=campaign`);
    for (const word of [
      'skipped',
      'queued',
      'pending',
      'reason',
      'Secret body',
      'campaignId',
      'content',
    ]) {
      expect(r.text).not.toContain(word);
    }
  });

  it('leaves customer access to the core: 403 without customer.view, 404 outside scope or tenant', async () => {
    const path = `/customers/${customerK}/timeline?kinds=campaign`;
    expect((await call('createOnly', path)).status).toBe(403);
    expect((await call('scoped', path)).status).toBe(404);
    expect((await call('tenantB', path)).status).toBe(404);
    const own = await call('tenantB', `/customers/${customerB}/timeline?kinds=campaign`);
    expect(json(own.text).items).toHaveLength(1);
    expect((await call('plain', `/customers/${customerB}/timeline?kinds=campaign`)).status).toBe(
      404,
    );
  });

  it('paginates without repeats or gaps', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 5; i++) {
      const query: string = `kinds=campaign&limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const page = await timeline('plain', query);
      seen.push(...page.items.map((x) => x.id));
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual([failedId, sentId, mergedSentId]);
  });

  it('merges with another kind', async () => {
    const { items } = await timeline('plain', 'kinds=campaign,appointment');
    expect(items.map((i) => i.kind)).toEqual(['campaign', 'campaign', 'campaign']);
  });
});
