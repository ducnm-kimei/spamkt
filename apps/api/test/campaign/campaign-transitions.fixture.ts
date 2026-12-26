// TEST-ONLY (S6-08b): the world of the campaign transition tests (tenant with branches A and B,
// a second tenant, a tenant whose plan lacks campaign) and helpers to force a campaign state.
// S6-08c: a second owner (o2), a second manager at A (ma2), an account and a segment at B.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { expect } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { giveCampaignPlan } from '../support/campaign-plan.js';
import { send } from '../support/http.js';
import { config, json, type Server, type SignedIn, signedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

export type Key = 'owner' | 'o2' | 'ma' | 'ma2' | 'mb' | 'mc' | 'sa' | 'rv' | 'foreign' | 'noPlan';
export type Campaign = Record<string, unknown> & { id: string; status: string; version: number };
const DAY = '2011-03-11';

/** `HH:MM` local (Asia/Ho_Chi_Minh) tomorrow, with its +07:00 offset. */
export const localTomorrow = (hm: string) =>
  `${new Date(Date.now() + 7 * 3_600_000 + 86_400_000).toISOString().slice(0, 10)}T${hm}:00+07:00`;

export async function transitionWorld() {
  const [tenant, otherTenant, planless] = [
    await createTestTenant(),
    await createTestTenant(),
    await createTestTenant(),
  ];
  await giveCampaignPlan(tenant);
  await giveCampaignPlan(otherTenant);
  await giveCampaignPlan(planless, false);
  const HOST = {
    a: `ct-${uuidv7()}.spa.localhost`,
    b: `ct-b-${uuidv7()}.spa.localhost`,
    c: `ct-c-${uuidv7()}.spa.localhost`,
  };
  const tenantOf = (key: Key) =>
    key === 'foreign' ? otherTenant : key === 'noPlan' ? planless : tenant;
  const actors = {} as Record<Key, SignedIn>;
  for (const key of [
    'owner',
    'o2',
    'ma',
    'ma2',
    'mb',
    'mc',
    'sa',
    'rv',
    'foreign',
    'noPlan',
  ] as const)
    actors[key] = await signedIn(tenantOf(key), `Staff ${key}`);
  const [A, B, F, N] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  for (const [t, keys, list] of [
    [tenant, ['owner', 'o2', 'ma', 'ma2', 'mb', 'mc', 'sa', 'rv'], [A, B]],
    [otherTenant, ['foreign'], [F]],
    [planless, ['noPlan'], [N]],
  ] as const)
    await withTenant(t, async (tx) => {
      await tx.insert(branches).values(list.map((id) => ({ id, tenantId: t, name: id })));
      const ids = await seedSystemRoles(tx, t);
      // mc: a custom role with campaign.create on branch A and no campaign.approve.
      const creatorOnly = uuidv7();
      const reportOnly = uuidv7();
      await tx.insert(roles).values({ id: creatorOnly, tenantId: t, name: `Tạo ${creatorOnly}` });
      await tx.insert(roles).values({ id: reportOnly, tenantId: t, name: `Report ${reportOnly}` });
      await tx.insert(rolePermissions).values({
        tenantId: t,
        roleId: creatorOnly,
        permissionKey: 'campaign.create',
        scope: 'branch',
      });
      await tx.insert(rolePermissions).values({
        tenantId: t,
        roleId: reportOnly,
        permissionKey: 'report.view',
        scope: 'all',
      });
      const roleOf = {
        owner: ids.owner,
        o2: ids.owner,
        ma: ids.manager,
        ma2: ids.manager,
        mb: ids.manager,
        mc: creatorOnly,
        sa: ids.sale,
        rv: reportOnly,
      };
      const branchOf = { ma: A, ma2: A, mb: B, mc: A, sa: A, rv: A };
      for (const key of keys)
        await tx.insert(userBranchRoles).values({
          tenantId: t,
          userId: actors[key].userId,
          roleId: key in roleOf ? roleOf[key as keyof typeof roleOf] : ids.owner,
          branchId: key in branchOf ? branchOf[key as keyof typeof branchOf] : null,
        });
    });
  const account = async (t: string, branch: string) => {
    const id = uuidv7();
    await asOwnerTenant(t, (c) =>
      c.query(
        // S6-10c: connected, so the feed tick does not pause its campaigns channel_down.
        `INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, session_state)
         VALUES ($1, $2, $3, 'zalo_personal', 'connected')`,
        [id, t, branch],
      ),
    );
    return id;
  };
  const accA = await account(tenant, A);
  const accB = await account(tenant, B);
  const accF = await account(otherTenant, F);
  const accN = await account(planless, N);
  const customers: { customer: string; conversation: string }[] = [];
  await withTenant(tenant, async (tx) => {
    for (let i = 0; i < 2; i++) {
      const customer = uuidv7();
      const conversation = uuidv7();
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, created_at, full_name)
        VALUES (${customer}, ${tenant}, 'manual', ${`${DAY}T05:00:00Z`}::timestamptz, ${`Khach ${i}`})`);
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_id)
        VALUES (${conversation}, ${tenant}, ${A}, ${accA}, ${customer}, 'user', ${`thr-${uuidv7()}`},
          'open', now(), now(), ${uuidv7()})`);
      customers.push({ customer, conversation });
    }
  });
  const app = await createApp(config, createLogger('silent'), [], {
    tenantResolver: {
      resolve: async (req) => {
        const host = (req.headers.host ?? '').split(':')[0];
        return host === HOST.b ? otherTenant : host === HOST.c ? planless : tenant;
      },
    },
  });
  await app.listen(0, '127.0.0.1');
  const server: Server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
  const hostOf = (key: Key) => (key === 'foreign' ? HOST.b : key === 'noPlan' ? HOST.c : HOST.a);
  const call = (key: Key, method: string, url: string, body?: unknown) =>
    send(server.port, method, `${hostOf(key)}:${server.port}`, url, {
      lines: [['authorization', `Bearer ${actors[key].token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const segmentOf = async (key: Key, branchId: string) => {
    const r = await call(key, 'POST', '/segments', {
      name: `Nhóm ${uuidv7()}`,
      branchId,
      filterVersion: 1,
      filter: { createdFrom: DAY, createdTo: DAY },
    });
    expect(r.status, r.text).toBe(201);
    return (json(r.text) as { id: string }).id;
  };
  const segA = await segmentOf('owner', A);
  const segA2 = await segmentOf('owner', A);
  const segB = await segmentOf('owner', B);
  const segF = await segmentOf('foreign', F);
  const segN = uuidv7();
  await asOwnerTenant(planless, (c) =>
    c.query(
      `INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by)
       VALUES ($1, $2, $3, 'N', '{}'::jsonb, 1, $4)`,
      [segN, planless, N, actors.noPlan.userId],
    ),
  );
  const create = async (key: Key = 'ma', extra: Record<string, unknown> = {}) => {
    const foreign = key === 'foreign';
    const r = await call(key, 'POST', '/campaigns', {
      name: `Chiến dịch ${uuidv7()}`,
      branchId: foreign ? F : A,
      channelAccountId: foreign ? accF : accA,
      segmentId: foreign ? segF : segA,
      template: 'Chào {ten_khach}, {co_so} có ưu đãi mới.',
      startsAt: localTomorrow('09:00'),
      ...extra,
    });
    expect(r.status, r.text).toBe(201);
    return json(r.text) as unknown as Campaign;
  };
  /** A campaign of the planless tenant, inserted directly (its plan refuses every route). */
  const planlessCampaign = async () => {
    const id = uuidv7();
    await asOwnerTenant(planless, (c) =>
      c.query(
        `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, name, segment_id, template, created_by)
         VALUES ($1, $2, $3, $4, 'N', $5, 'Hello', $6)`,
        [id, planless, N, accN, segN, actors.noPlan.userId],
      ),
    );
    return id;
  };
  /** Forces a status with valid snapshot columns (CHECK campaigns_approved); version unchanged. */
  const force = (id: string, status: string, t = tenant) =>
    asOwnerTenant(t, (c) =>
      c.query(
        `UPDATE campaigns SET status = $2, starts_at = COALESCE(starts_at, now() + interval '1 day'),
           filter_snapshot = '{}'::jsonb, filter_version = 1, rules_snapshot = '{}'::jsonb,
           approved_by = $3, approved_at = now(),
           pause_reason = CASE $2 WHEN 'paused' THEN 'manual' WHEN 'auto_paused' THEN 'error_rate' END,
           paused_at = CASE WHEN $2 IN ('paused', 'auto_paused') THEN now() END,
           completed_at = CASE WHEN $2 = 'completed' THEN now() END,
           cancelled_at = CASE WHEN $2 = 'cancelled' THEN now() END
         WHERE id = $1`,
        [id, status, t === tenant ? actors.owner.userId : actors.foreign.userId],
      ),
    );
  const recipient = (campaignId: string, i: number, status: 'pending' | 'queued') =>
    asOwnerTenant(tenant, (c) =>
      c.query(
        `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
           conversation_id, status, queued_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $7 = 'queued' THEN now() END)`,
        [
          uuidv7(),
          tenant,
          campaignId,
          accA,
          customers[i]!.customer,
          customers[i]!.conversation,
          status,
        ],
      ),
    );
  /** Sets tenants.settings.campaign.approvalRequired of the main tenant. */
  const approval = (on: boolean) =>
    asOwnerTenant(tenant, (c) =>
      c.query(
        `UPDATE tenants SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{campaign}',
           COALESCE(settings->'campaign', '{}'::jsonb) || jsonb_build_object('approvalRequired', $2::boolean))
         WHERE id = $1`,
        [tenant, on],
      ),
    );
  /** Runs one statement as the table owner in the main tenant. */
  const exec = (text: string, params: unknown[] = []) =>
    asOwnerTenant(tenant, (c) => c.query(text, params));
  const rows = <T extends Record<string, unknown>>(q: SQL) =>
    withTenant(tenant, async (tx) => (await tx.execute<T>(q)).rows);
  const close = async () => {
    await server.app.close();
    await closeDatabase();
  };
  return {
    tenant,
    otherTenant,
    actors,
    A,
    B,
    accA,
    accB,
    segA,
    segA2,
    segB,
    approval,
    exec,
    call,
    create,
    planlessCampaign,
    force,
    recipient,
    rows,
    close,
    server,
    hostOf,
  };
}
