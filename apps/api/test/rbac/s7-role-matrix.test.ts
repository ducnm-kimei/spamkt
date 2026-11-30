// S7-20a; permissions.md §2/§7.8; Q-65 (1a). Handwritten outcomes over real HTTP/Postgres/Redis.
import { campaignTotalsReportSchema, dashboardResponseSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { send, type Reply } from '../support/http.js';
import {
  addRoleHolder,
  addRoleWithGrants,
  buildWorld,
  type Loc,
  type TenantWorld,
  type World,
} from '../support/permission-world.js';
import {
  bindHost,
  codeOf,
  json,
  openSession,
  startServer,
  type Server,
} from '../support/session-http.js';

// The actual owner/manager/doctor/sale/technician roles come from provision_tenant, not copies.
const ROLE_GRANTS = {
  reportOnly: [{ permission: 'report.view', scope: 'all' }],
  settingsOnly: [{ permission: 'tenant.settings', scope: 'all' }],
  none: [],
} as const;
// actor, reports status, campaignBookings present, import/export pass the permission guard.
const MATRIX = [
  ['owner', 200, true, true],
  ['mgrQ1', 200, true, false],
  ['mgrQ3', 200, true, false],
  ['doctor', 403, false, false],
  ['sale', 403, false, false],
  ['ktv', 403, false, false],
  ['reportOnly', 403, false, false],
  ['settingsOnly', 403, false, false],
  ['none', 403, false, false],
  ['revoked', 403, false, false],
  ['foreign', 200, true, true],
] as const;
type Key = (typeof MATRIX)[number][0];
interface Who {
  tenant: TenantWorld;
  userId: string;
  token: string;
}
let server: Server;
let world: World;
let campaignId: string;
let RANGE: string;
const actors = {} as Record<Key, Who>;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function call(key: Key, method: string, path: string, body?: unknown): Promise<Reply> {
  const actor = actors[key];
  return send(server.port, method, `${actor.tenant.host}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actor.token}`]],
    body: body === undefined ? null : JSON.stringify(body),
    ...(path === '/customers/imports' ? { headers: { 'content-type': XLSX } } : {}),
  });
}
async function holder(tenant: TenantWorld, roleId: string, loc: Loc): Promise<Who> {
  const userId = await addRoleHolder(tenant, roleId, loc);
  return { tenant, userId, token: (await openSession(tenant.tenantId, userId)).token };
}

async function seed(account: string, day: string) {
  const tenant = world.a.tenantId;
  const branch = world.a.q1;
  const actor = actors.owner.userId;
  const [customer, conversation, message, link, service] = Array.from({ length: 5 }, () => uuid());
  // Historical attribution columns are writable only by the fixture owner, with tenant RLS on.
  await asOwnerTenant(tenant, async (c) => {
    await c.query('INSERT INTO services(id,tenant_id,name,duration_minutes) VALUES ($1,$2,$3,60)', [
      service,
      tenant,
      'S7 matrix service',
    ]);
    await c.query('INSERT INTO branch_services(tenant_id,branch_id,service_id) VALUES ($1,$2,$3)', [
      tenant,
      branch,
      service,
    ]);
    await c.query('INSERT INTO branch_performers(tenant_id,branch_id,user_id) VALUES ($1,$2,$3)', [
      tenant,
      branch,
      actor,
    ]);
    await c.query(
      `INSERT INTO customers(id,tenant_id,primary_branch_id,source)
      VALUES ($1,$2,$3,'manual')`,
      [customer, tenant, branch],
    );
    await c.query(
      `INSERT INTO conversations(id,tenant_id,branch_id,channel_account_id,customer_id,
      thread_type,thread_id,status_at,last_message_at) VALUES ($1,$2,$3,$4,$5,'user',$6,now(),now())`,
      [conversation, tenant, branch, account, customer, `s7-matrix-${conversation}`],
    );
    const sent = `${day}T09:00:00+07:00`;
    await c.query(
      `INSERT INTO campaign_recipients(id,tenant_id,campaign_id,channel_account_id,
      customer_id,conversation_id,status,queued_at,decided_at,message_id,message_sent_at)
      VALUES ($1,$2,$3,$4,$5,$6,'sent',now(),now(),$7,$8::timestamptz)`,
      [uuid(), tenant, campaignId, account, customer, conversation, message, sent],
    );
    await c.query(
      `INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,
      direction,origin,msg_type,content_kind,text,external_message_id,send_status,received_at)
      VALUES ($1,$2,$3::timestamptz,$4,$5,'outbound','campaign','webchat','text',
        'S7 fixture',$6,'sent',$3::timestamptz)`,
      [message, tenant, sent, conversation, account, uuid()],
    );
    await c.query(
      `INSERT INTO booking_links(id,tenant_id,customer_id,branch_id,conversation_id,
      purpose,token_digest,expires_at,created_by,campaign_id,created_at)
      VALUES ($1,$2,$3,$4,$5,'booking',sha256(convert_to(random()::text,'UTF8')),
        $8::timestamptz + interval '6 days',$6,$7,$8::timestamptz - interval '1 second')`,
      [link, tenant, customer, branch, conversation, actor, campaignId, sent],
    );
    await c.query(
      `INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,
      performer_user_id,starts_at,ends_at,blocked_until,status,source,booking_link_id,
      consent_text_version,consented_at,created_at)
      VALUES ($1,$2,$3,$4,$5,$6,now()+interval '1 day',now()+interval '1 day 1 hour',
        now()+interval '1 day 1 hour','cancelled','booking_link',$7,'v1',now(),$8::timestamptz)`,
      [uuid(), tenant, customer, branch, service, actor, link, `${day}T09:30:00+07:00`],
    );
  });
}

beforeAll(async () => {
  server = await startServer();
  // buildWorld already gives A and B campaign-enabled subscriptions; giveCampaignPlan would
  // insert a duplicate subscription, so reuse the plans it provisions.
  world = await buildWorld(bindHost);
  for (const [key, role, loc] of [
    ['owner', 'owner', 'chain'],
    ['mgrQ1', 'manager', 'q1'],
    ['mgrQ3', 'manager', 'q3'],
    ['doctor', 'doctor', 'q1'],
    ['sale', 'sale', 'q1'],
    ['ktv', 'technician', 'q1'],
    ['revoked', 'manager', 'q1'],
  ] as const)
    actors[key] = await holder(world.a, world.a.roleIds[role], loc);
  for (const key of ['reportOnly', 'settingsOnly', 'none'] as const)
    actors[key] = await holder(
      world.a,
      await addRoleWithGrants(world.a, ROLE_GRANTS[key]),
      'chain',
    );
  actors.foreign = await holder(world.b, world.b.roleIds.owner, 'chain');

  const account = uuid();
  await asOwnerTenant(world.a.tenantId, (c) =>
    c.query(
      `INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,session_state)
      VALUES ($1,$2,$3,'zalo_personal','connected')`,
      [account, world.a.tenantId, world.a.q1],
    ),
  );
  const segment = await call('owner', 'POST', '/segments', {
    name: `S7 matrix ${uuid()}`,
    branchId: world.a.q1,
    filterVersion: 1,
    filter: { createdFrom: '2011-03-11', createdTo: '2011-03-11' },
  });
  expect(segment.status).toBe(201);
  const tomorrow = new Date(Date.now() + 7 * 3_600_000 + 86_400_000).toISOString().slice(0, 10);
  const campaign = await call('owner', 'POST', '/campaigns', {
    name: `S7 matrix ${uuid()}`,
    branchId: world.a.q1,
    channelAccountId: account,
    segmentId: json(segment.text).id,
    template: 'Chào {ten_khach}',
    startsAt: `${tomorrow}T09:00:00+07:00`,
  });
  expect(campaign.status).toBe(201);
  campaignId = String(json(campaign.text).id);
  const day = await withTenant(
    world.a.tenantId,
    async (tx) =>
      (
        await tx.execute<{ day: string }>(sql`SELECT
          (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS day`)
      ).rows[0]!.day,
  );
  RANGE = `from=${day}&to=${day}`;
  await seed(account, day);

  const token = actors.revoked.token;
  expect((await call('revoked', 'GET', `/reports/campaigns?${RANGE}`)).status).toBe(200);
  const before = await call('revoked', 'GET', '/dashboard');
  expect(before.status).toBe(200);
  expect(dashboardResponseSchema.parse(json(before.text)).cards).toHaveProperty('campaignBookings');
  await withTenant(world.a.tenantId, async (tx) => {
    await lockRbacRevision(tx);
    // Remove this manager's grants through its assignment, keeping the shared system role intact.
    await tx.execute(sql`DELETE FROM user_branch_roles WHERE user_id = ${actors.revoked.userId}`);
  });
  expect(
    await server.app.get(PermissionCache).invalidate(world.a.tenantId, [actors.revoked.userId]),
  ).toBe(true);
  expect(actors.revoked.token).toBe(token);
}, 120_000);

afterAll(async () => {
  try {
    await server?.app.close();
  } finally {
    await closeDatabase();
  }
});

describe('S7 handwritten role matrix', () => {
  it.each(MATRIX)('%s: GET /reports/campaigns', async (key, expected) => {
    const reply = await call(key, 'GET', `/reports/campaigns?${RANGE}`);
    expect(reply.status, `${key}: campaign report status`).toBe(expected);
    if (expected === 200) campaignTotalsReportSchema.parse(json(reply.text));
    else expect(codeOf(reply)).toBe('403 PERMISSION_DENIED');
  });

  it.each(MATRIX)('%s: GET /dashboard campaignBookings presence', async (key, _status, present) => {
    const reply = await call(key, 'GET', '/dashboard');
    expect(reply.status, `${key}: dashboard status`).toBe(200);
    const { cards } = dashboardResponseSchema.parse(json(reply.text));
    if (present) expect(cards).toHaveProperty('campaignBookings');
    else expect(cards).not.toHaveProperty('campaignBookings');
  });

  for (const path of ['/customers/imports', '/customers/exports']) {
    it.each(MATRIX)(`%s: POST ${path}`, async (key, _status, _present, allowed) => {
      const reply = await call(
        key,
        'POST',
        path,
        path.endsWith('/exports') ? { branchIds: [] } : undefined,
      );
      if (allowed) {
        expect(reply.status, `${key}: ${path} passes the permission guard`).not.toBe(403);
        expect([400, 404, 422], `${key}: invalid request fails validation`).toContain(reply.status);
      } else expect(codeOf(reply), `${key}: ${path}`).toBe('403 PERMISSION_DENIED');
    });
  }
});

describe('S7 aggregate branch scope and tenant isolation', () => {
  it.each(['owner', 'mgrQ1', 'mgrQ3', 'foreign'] as const)(
    '%s sees only in-scope totals',
    async (key) => {
      const reply = await call(key, 'GET', `/reports/campaigns?${RANGE}`);
      expect(reply.status).toBe(200);
      const totals = campaignTotalsReportSchema.parse(json(reply.text));
      if (key === 'owner' || key === 'mgrQ1') {
        expect(totals.sent).toBeGreaterThanOrEqual(1);
        expect(totals.bookings).toBe(1);
      } else {
        // Removing campaign scope makes mgrQ3.sent become 1; removing RLS exposes A in B.
        expect(totals.sent).toBe(0);
        expect(totals.bookings).toBe(0);
      }
      if (key === 'foreign') expect(reply.text.includes(campaignId)).toBe(false);
    },
  );

  it.each(['owner', 'mgrQ1', 'mgrQ3', 'foreign'] as const)(
    '%s dashboard counts only its campaign bookings',
    async (key) => {
      const reply = await call(key, 'GET', '/dashboard');
      expect(reply.status).toBe(200);
      const { cards } = dashboardResponseSchema.parse(json(reply.text));
      expect(cards.campaignBookings).toEqual({
        bookings: key === 'owner' || key === 'mgrQ1' ? 1 : 0,
        completed: 0,
      });
      if (key === 'foreign') expect(reply.text.includes(campaignId)).toBe(false);
    },
  );
});
