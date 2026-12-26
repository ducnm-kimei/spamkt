// S6-15a: handwritten permission expectations over real HTTP, tenant RLS and branch scopes.
// Route discovery only checks completeness; it never supplies the expected permissions or results.
import { problemSchema, type Permission } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { giveCampaignPlan } from '../support/campaign-plan.js';
import {
  CAMPAIGN_ROUTE_TABLE,
  isCampaignRoute,
  missingRows,
  staleRows,
} from '../support/campaign-route-specs.js';
import { send, type Reply } from '../support/http.js';
import { PNG_1X1 } from '../support/images.js';
import { discover } from '../support/permission-driver.js';
import {
  addRoleHolder,
  addRoleWithGrants,
  buildWorld,
  type Loc,
  type Scope,
  type TenantWorld,
  type World,
} from '../support/permission-world.js';
import { bindHost, codeOf, json, openSession, startServer } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const server = await startServer();
const mounted = discover(server.app);
const routes = Object.keys(CAMPAIGN_ROUTE_TABLE);
const DENIED = ['sale', 'ktv', 'doctor', 'none', 'revoked'] as const;
type Denied = (typeof DENIED)[number];
type SingleKey = 'createQ1' | 'approveQ1' | 'settingsOnly';
type Key = 'owner' | 'mgrQ1' | 'mgrQ3' | 'foreign' | 'noPlan' | SingleKey | Denied;
interface Who {
  readonly tenant: TenantWorld;
  readonly userId: string;
  readonly token: string;
}
interface Campaign {
  readonly id: string;
  readonly version: number;
  readonly status: string;
}
type State = 'draft' | 'pending_approval' | 'scheduled' | 'paused';
interface Target {
  readonly method: string;
  readonly url: string;
  readonly body?: unknown;
}

let world: World;
let planless: TenantWorld;
const who = {} as Record<Key, Who>;
const deniedWithoutPlan = {} as Record<Denied, Who>;
const accounts = {} as Record<'q1' | 'q3', string>;
const segments = {} as Record<'q1' | 'q3' | 'chain', string>;
const campaigns = {} as Record<State | 'q3' | 'image', Campaign>;
let createPending: Campaign;
let planlessCustomer: string;
const forbidden = '403 PERMISSION_DENIED';
const notFound = '404 NOT_FOUND';
const SINGLE_PERMISSIONS = [
  ['createQ1', 'campaign.create'],
  ['approveQ1', 'campaign.approve'],
  ['settingsOnly', 'tenant.settings'],
] as const;
const successCode = (route: string) =>
  ['POST /campaigns', 'POST /campaigns/images', 'POST /segments'].includes(route) ? '201' : '200';

// permissions.md §7.6 item 3: while approvalRequired is true, approving/rejecting/scheduling
// needs campaign.approve at all scope (campaign-transition.service.ts:295-301).
// All targets are created by mgrQ1, so none is a self-approval by approveQ1.
const SINGLE_PERMISSION_EXCEPTIONS: Partial<Record<SingleKey, Readonly<Record<string, string>>>> = {
  approveQ1: {
    'POST /campaigns/:id/approve': forbidden,
    'POST /campaigns/:id/reject': forbidden,
    'POST /campaigns/:id/schedule': forbidden,
  },
  createQ1: {
    // permissions.md §7.6 item 3: only paused_by or an approver may resume a manual pause.
    // The target was paused by mgrQ1; campaign-status.ts:80-83 returns INVALID_TRANSITION,
    // mapped to HTTP 409 by campaign-transition.service.ts:97 (not PERMISSION_DENIED).
    'POST /campaigns/:id/resume': '409 INVALID_TRANSITION',
  },
};
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const missingUrl = (url: string) => url.replace(UUID, () => uuid());
const shape = (reply: Reply) => {
  const p = problemSchema.parse(json(reply.text));
  return { type: p.type, title: p.title, status: p.status, code: p.code, detail: p.detail };
};
const filter = { createdFrom: '2011-03-11', createdTo: '2011-03-11' };
const tomorrow = () =>
  `${new Date(Date.now() + 7 * 3_600_000 + 86_400_000).toISOString().slice(0, 10)}T09:00:00+07:00`;

// Relevant owner/manager grants and the complete Sale/KTV/Doctor rows of permissions.md §2.
// No system template or controller metadata is used to derive the expected permissions.
const GRANTS: Record<
  'owner' | 'manager' | 'creator' | 'sale' | 'ktv' | 'doctor' | 'none',
  readonly { permission: Permission; scope: Scope }[]
> = {
  owner: [
    { permission: 'campaign.create', scope: 'all' },
    { permission: 'campaign.approve', scope: 'all' },
    { permission: 'tenant.settings', scope: 'all' },
    { permission: 'customer.view', scope: 'all' },
    { permission: 'customer.edit', scope: 'all' },
  ],
  manager: [
    { permission: 'campaign.create', scope: 'branch' },
    { permission: 'campaign.approve', scope: 'branch' },
  ],
  creator: [{ permission: 'campaign.create', scope: 'branch' }],
  sale: [
    { permission: 'chat.view', scope: 'assigned' },
    { permission: 'chat.send', scope: 'assigned' },
    { permission: 'chat.queue', scope: 'branch' },
    { permission: 'customer.view', scope: 'assigned' },
    { permission: 'customer.edit', scope: 'assigned' },
    { permission: 'appointment.create', scope: 'assigned' },
    { permission: 'appointment.view', scope: 'assigned' },
    { permission: 'shift.view', scope: 'branch' },
    { permission: 'report.view', scope: 'own' },
  ],
  ktv: [
    { permission: 'chat.view', scope: 'assigned' },
    { permission: 'chat.send', scope: 'assigned' },
    { permission: 'customer.view', scope: 'assigned' },
    { permission: 'customer.clinical.view', scope: 'assigned' },
    { permission: 'customer.clinical.note', scope: 'assigned' },
    { permission: 'appointment.view', scope: 'own' },
    { permission: 'shift.view', scope: 'branch' },
    { permission: 'shift.register', scope: 'own' },
    { permission: 'report.view', scope: 'own' },
    { permission: 'inventory.consume', scope: 'assigned' },
  ],
  doctor: [
    { permission: 'chat.view', scope: 'all' },
    { permission: 'chat.send', scope: 'all' },
    { permission: 'customer.view', scope: 'all' },
    { permission: 'customer.clinical.view', scope: 'all' },
    { permission: 'customer.clinical.note', scope: 'all' },
    { permission: 'appointment.view', scope: 'own' },
    { permission: 'shift.view', scope: 'branch' },
    { permission: 'shift.register', scope: 'own' },
    { permission: 'report.view', scope: 'own' },
    { permission: 'inventory.view', scope: 'all' },
  ],
  none: [],
};

function call(actor: Who, method: string, url: string, body?: unknown): Promise<Reply> {
  return send(server.port, method, `${actor.tenant.host}:${server.port}`, url, {
    body: body === undefined ? null : Buffer.isBuffer(body) ? body : JSON.stringify(body),
    ...(Buffer.isBuffer(body) ? { headers: { 'content-type': 'image/png' } } : {}),
    lines: [['authorization', `Bearer ${actor.token}`]],
  });
}
const hit = (key: Key, method: string, url: string, body?: unknown) =>
  call(who[key], method, url, body);

async function holder(tenant: TenantWorld, roleId: string, loc: Loc): Promise<Who> {
  const userId = await addRoleHolder(tenant, roleId, loc);
  return { tenant, userId, token: (await openSession(tenant.tenantId, userId)).token };
}

async function newSegment(branchId: string | null): Promise<string> {
  const reply = await hit('owner', 'POST', '/segments', {
    name: `Matrix ${uuid()}`,
    branchId,
    filterVersion: 1,
    filter,
  });
  expect(reply.status, reply.text).toBe(201);
  return String(json(reply.text).id);
}

const campaignBody = (loc: 'q1' | 'q3' = 'q1') => ({
  name: `Matrix ${uuid()}`,
  branchId: world.a[loc],
  channelAccountId: accounts[loc],
  segmentId: segments[loc],
  template: 'Chào {ten_khach}, {co_so} có ưu đãi mới.',
  startsAt: tomorrow(),
});

async function move(key: Key, campaign: Campaign, action: string): Promise<Campaign> {
  const reply = await hit(key, 'POST', `/campaigns/${campaign.id}/${action}`, {
    version: campaign.version,
  });
  expect(reply.status, reply.text).toBe(200);
  return json(reply.text) as unknown as Campaign;
}

async function newCampaign(
  state: State = 'draft',
  key: 'owner' | 'mgrQ1' | 'createQ1' = 'mgrQ1',
  loc: 'q1' | 'q3' = 'q1',
): Promise<Campaign> {
  const reply = await hit(key, 'POST', '/campaigns', campaignBody(loc));
  expect(reply.status, reply.text).toBe(201);
  let campaign = json(reply.text) as unknown as Campaign;
  expect(campaign.status).toBe('draft');
  if (state !== 'draft') campaign = await move(key, campaign, 'submit');
  if (state === 'scheduled' || state === 'paused') {
    campaign = await move('owner', campaign, 'approve');
  }
  if (state === 'paused') campaign = await move(key, campaign, 'pause');
  expect(campaign.status).toBe(state);
  return campaign;
}

async function newImageCampaign(): Promise<Campaign> {
  const upload = await hit('mgrQ1', 'POST', `/campaigns/images?branchId=${world.a.q1}`, PNG_1X1);
  expect(upload.status, upload.text).toBe(201);
  const reply = await hit('mgrQ1', 'POST', '/campaigns', {
    ...campaignBody(),
    imageId: json(upload.text).imageId,
  });
  expect(reply.status, reply.text).toBe(201);
  return json(reply.text) as unknown as Campaign;
}

async function target(route: string, fresh = false): Promise<Target> {
  const [method, path] = route.split(' ') as [string, string];
  if (path === '/campaigns') {
    return { method, url: path, ...(method === 'POST' ? { body: campaignBody() } : {}) };
  }
  if (path === '/campaigns/eligibility-preview') {
    return {
      method,
      url: path,
      body: {
        branchId: world.a.q1,
        channelAccountId: accounts.q1,
        segmentId: segments.q1,
        kind: 'reactivation',
        trigger: { type: 'reactivation' },
      },
    };
  }
  if (path === '/campaigns/images') {
    return { method, url: `${path}?branchId=${world.a.q1}`, body: PNG_1X1 };
  }
  if (path === '/campaigns/:id/image') {
    return { method, url: path.replace(':id', campaigns.image.id) };
  }
  if (path.startsWith('/campaigns/')) {
    const state: State = /\/(approve|reject)$/.test(path)
      ? 'pending_approval'
      : path.endsWith('/pause')
        ? 'scheduled'
        : path.endsWith('/resume')
          ? 'paused'
          : 'draft';
    const campaign = fresh && method !== 'GET' ? await newCampaign(state) : campaigns[state];
    const detail = await hit('owner', 'GET', `/campaigns/${campaign.id}`);
    expect(detail.status, detail.text).toBe(200);
    const version = Number(json(detail.text).version);
    const body =
      method === 'PATCH'
        ? { version, name: `Edited ${uuid()}` }
        : method === 'POST'
          ? { version, ...(path.endsWith('/reject') ? { reason: 'Matrix rejection' } : {}) }
          : undefined;
    return { method, url: path.replace(':id', campaign.id), ...(body ? { body } : {}) };
  }
  if (path === '/segments') {
    return {
      method,
      url: path,
      ...(method === 'POST'
        ? { body: { name: `Matrix ${uuid()}`, branchId: world.a.q1, filterVersion: 1, filter } }
        : {}),
    };
  }
  if (path === '/segments/preview') {
    return {
      method,
      url: path,
      body: { channelAccountId: accounts.q1, filterVersion: 1, filter },
    };
  }
  if (path === '/segments/:id') {
    const id = fresh && method === 'PATCH' ? await newSegment(world.a.q1) : segments.q1;
    const detail = await hit('owner', 'GET', `/segments/${id}`);
    expect(detail.status, detail.text).toBe(200);
    return {
      method,
      url: path.replace(':id', id),
      ...(method === 'PATCH'
        ? { body: { version: Number(json(detail.text).version), name: `Edited ${uuid()}` } }
        : {}),
    };
  }
  if (path === '/tenant/campaign') {
    return {
      method,
      url: path,
      ...(method === 'PATCH' ? { body: { approvalRequired: true } } : {}),
    };
  }
  throw new Error(`Missing handwritten target: ${route}`);
}

async function cancelFreshTarget(t: Target): Promise<void> {
  if (t.method === 'GET') return;
  const id = /^\/campaigns\/([0-9a-f-]+)(?:\/|$)/.exec(t.url)?.[1];
  if (id === undefined) return;
  const reply = await hit('owner', 'GET', `/campaigns/${id}`);
  expect(reply.status, reply.text).toBe(200);
  const campaign = json(reply.text) as unknown as Campaign;
  if (campaign.status !== 'cancelled' && campaign.status !== 'completed') {
    // Keep the real per-branch active limit available for the next independent write case.
    await move('owner', campaign, 'cancel');
  }
}

async function historyCounts(): Promise<number[]> {
  const counts: number[] = [];
  for (const campaign of [...Object.values(campaigns), createPending]) {
    const reply = await hit('owner', 'GET', `/campaigns/${campaign.id}/history`);
    expect(reply.status, reply.text).toBe(200);
    const items = json(reply.text).items;
    expect(Array.isArray(items)).toBe(true);
    counts.push((items as unknown[]).length);
  }
  return counts;
}

beforeAll(async () => {
  world = await buildWorld(bindHost);
  // buildWorld already provisions Q1/Q3 and campaign-enabled plans/subscriptions for A and B.
  // giveCampaignPlan inserts (rather than replaces) a subscription, so it is only needed for C.
  const tenantId = await createTestTenant();
  const [q1, q3] = [uuid(), uuid()];
  const roleIds = await withTenant(tenantId, async (tx) => {
    const ids = await seedSystemRoles(tx, tenantId);
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${q1}::uuid, ${tenantId}::uuid, 'C Q1'), (${q3}::uuid, ${tenantId}::uuid, 'C Q3')`);
    return ids;
  });
  planless = {
    tenantId,
    host: `s615-c-${uuid()}.spa.localhost`,
    q1,
    q3,
    roleIds: { ...roleIds, custom: roleIds.sale },
    customRoleName: 'Unused',
  };
  bindHost(planless.host, tenantId);
  await giveCampaignPlan(tenantId, false);

  const owner = await addRoleWithGrants(world.a, GRANTS.owner);
  const manager = await addRoleWithGrants(world.a, GRANTS.manager);
  const creator = await addRoleWithGrants(world.a, GRANTS.creator);
  who.owner = await holder(world.a, owner, 'chain');
  who.mgrQ1 = await holder(world.a, manager, 'q1');
  who.mgrQ3 = await holder(world.a, manager, 'q3');
  who.createQ1 = await holder(world.a, creator, 'q1');
  who.approveQ1 = await holder(
    world.a,
    await addRoleWithGrants(world.a, [{ permission: 'campaign.approve', scope: 'branch' }]),
    'q1',
  );
  who.settingsOnly = await holder(
    world.a,
    await addRoleWithGrants(world.a, [{ permission: 'tenant.settings', scope: 'all' }]),
    'q1',
  );
  who.foreign = await holder(world.b, await addRoleWithGrants(world.b, GRANTS.owner), 'chain');
  who.noPlan = await holder(planless, planless.roleIds.owner, 'chain');

  for (const key of DENIED) {
    const grants = key === 'revoked' ? GRANTS.creator : GRANTS[key];
    const role = await addRoleWithGrants(world.a, grants);
    who[key] = await holder(world.a, role, 'q1');
    const noPlanRole = await addRoleWithGrants(planless, grants);
    deniedWithoutPlan[key] = await holder(planless, noPlanRole, 'q1');
    if (key === 'revoked') {
      expect(codeOf(await hit(key, 'GET', '/campaigns'))).toBe('200');
      expect(codeOf(await call(deniedWithoutPlan[key], 'GET', '/campaigns'))).toBe(
        '403 CAMPAIGN_DISABLED',
      );
      for (const [tenant, id, actor] of [
        [world.a, role, who[key]],
        [planless, noPlanRole, deniedWithoutPlan[key]],
      ] as const) {
        await withTenant(tenant.tenantId, async (tx) => {
          await lockRbacRevision(tx);
          await tx.execute(sql`DELETE FROM role_permissions
            WHERE role_id = ${id}::uuid AND permission_key = 'campaign.create'`);
        });
        await server.app.get(PermissionCache).invalidate(tenant.tenantId, [actor.userId]);
      }
    }
  }

  for (const loc of ['q1', 'q3'] as const) {
    const id = uuid();
    await asOwnerTenant(world.a.tenantId, (client) =>
      client.query(
        `INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, session_state)
         VALUES ($1, $2, $3, 'zalo_personal', 'connected')`,
        [id, world.a.tenantId, world.a[loc]],
      ),
    );
    accounts[loc] = id;
    segments[loc] = await newSegment(world.a[loc]);
  }
  segments.chain = await newSegment(null);
  const settings = await hit('owner', 'PATCH', '/tenant/campaign', { approvalRequired: true });
  expect(settings.status, settings.text).toBe(200);
  for (const state of ['draft', 'pending_approval', 'paused', 'scheduled'] as const) {
    campaigns[state] = await newCampaign(state);
  }
  campaigns.q3 = await newCampaign('draft', 'owner', 'q3');
  campaigns.image = await newImageCampaign();
  createPending = await newCampaign('pending_approval', 'createQ1');
  planlessCustomer = uuid();
  await withTenant(planless.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${planlessCustomer}::uuid, ${planless.tenantId}::uuid, 'manual')`),
  );
}, 180_000);

afterAll(async () => {
  await server.app.close();
  await closeDatabase();
});

describe('S6 route coverage checker', () => {
  it('has a handwritten row for every mounted S6 route and no stale rows', () => {
    expect(missingRows(mounted)).toEqual([]);
    expect(staleRows(mounted.filter(isCampaignRoute))).toEqual([]);
    expect(mounted.filter(isCampaignRoute)).toHaveLength(25);
  });
});

describe('S6 functional permission, plan, scope and tenant matrix', () => {
  for (const route of routes) {
    it(
      route,
      async () => {
        const t = await target(route);
        const before = await historyCounts();
        try {
          for (const key of DENIED) {
            expect(codeOf(await hit(key, t.method, t.url, t.body)), `${key}: ${route}`).toBe(
              forbidden,
            );
            expect(
              codeOf(await call(deniedWithoutPlan[key], t.method, t.url, t.body)),
              `${key} without campaign plan: ${route}`,
            ).toBe(forbidden);
          }
          expect(codeOf(await hit('noPlan', t.method, t.url, t.body)), route).toBe(
            '403 CAMPAIGN_DISABLED',
          );
          if (route.includes('/:id')) {
            for (const key of ['mgrQ3', 'foreign'] as const) {
              const reply = await hit(key, t.method, t.url, t.body);
              const missing = await hit(key, t.method, missingUrl(t.url), t.body);
              expect(codeOf(reply), `${key}: ${route}`).toBe(notFound);
              expect(codeOf(missing), `${key}: missing id`).toBe(notFound);
              expect(shape(reply), `${key}: indistinguishable 404`).toEqual(shape(missing));
            }
          }
        } finally {
          expect(await historyCounts(), `${route}: rejected calls do not add history`).toEqual(
            before,
          );
        }
      },
      60_000,
    );
  }
});

describe('S6 handwritten permission column against single-permission actors', () => {
  for (const [route, row] of Object.entries(CAMPAIGN_ROUTE_TABLE)) {
    for (const [key, permission] of SINGLE_PERMISSIONS) {
      it(`${key}: ${route}`, async () => {
        // Fresh Q1 targets avoid state/version conflicts and use a Q1 segment/account. No extra
        // grant is needed for these references: campaign.service.ts:87-95 and
        // segment-preview.service.ts:33-37 check the caller's campaign scope directly.
        const t = await target(route, true);
        const expected = row.permission.includes(permission)
          ? (SINGLE_PERMISSION_EXCEPTIONS[key]?.[route] ?? successCode(route))
          : forbidden;
        try {
          const reply = await hit(key, t.method, t.url, t.body);
          expect(codeOf(reply), `${key} holds only ${permission}: ${route}: ${reply.text}`).toBe(
            expected,
          );
        } finally {
          await cancelFreshTarget(t);
        }
      }, 60_000);
    }
  }

  it('a create-only holder can resume the campaign they paused themselves', async () => {
    const campaign = await newCampaign('scheduled');
    const url = `/campaigns/${campaign.id}/resume`;
    try {
      const paused = await move('createQ1', campaign, 'pause');
      const reply = await hit('createQ1', 'POST', url, { version: paused.version });
      expect(codeOf(reply), reply.text).toBe('200');
    } finally {
      await cancelFreshTarget({ method: 'POST', url });
    }
  });
});

describe('S6 in-scope permission holders', () => {
  it.each([
    { kind: 'reactivation', trigger: { type: 'reactivation' } },
    { kind: 'drip', trigger: { type: 'segment_entry' } },
  ])('previews $kind using actual in-scope account and segment references', async (mode) => {
    const t = await target('POST /campaigns/eligibility-preview');
    expect(codeOf(await hit('createQ1', t.method, t.url, { ...(t.body as object), ...mode }))).toBe(
      '200',
    );
    expect(
      codeOf(await hit('approveQ1', t.method, t.url, { ...(t.body as object), ...mode })),
    ).toBe(forbidden);
  });

  for (const route of routes) {
    it(`owner can call ${route} with a valid target`, async () => {
      const t = await target(route, true);
      const reply = await hit('owner', t.method, t.url, t.body);
      expect(codeOf(reply), reply.text).toBe(successCode(route));
    });
  }

  it('allows mgrQ1 to read Q1 and hides chain-wide segments', async () => {
    expect(codeOf(await hit('mgrQ1', 'GET', `/campaigns/${campaigns.draft.id}`))).toBe('200');
    const reply = await hit('mgrQ1', 'GET', `/segments/${segments.chain}`);
    const missing = await hit('mgrQ1', 'GET', `/segments/${uuid()}`);
    expect(codeOf(reply)).toBe(notFound);
    expect(shape(reply)).toEqual(shape(missing));
  });

  it('refuses self approval and branch approval of another creator while approval is enabled', async () => {
    const before = await historyCounts();
    expect(
      codeOf(
        await hit('mgrQ1', 'POST', `/campaigns/${campaigns.pending_approval.id}/approve`, {
          version: campaigns.pending_approval.version,
        }),
      ),
    ).toBe('403 CAMPAIGN_SELF_APPROVAL');
    expect(
      codeOf(
        await hit('mgrQ1', 'POST', `/campaigns/${createPending.id}/approve`, {
          version: createPending.version,
        }),
      ),
    ).toBe(forbidden);
    expect(await historyCounts()).toEqual(before);
  });

  it.each(['approve', 'reject', 'schedule'])(
    'refuses createQ1 on %s because campaign.create does not grant approval',
    async (action) => {
      const before = await historyCounts();
      const campaign = action === 'schedule' ? campaigns.draft : campaigns.pending_approval;
      const reply = await hit('createQ1', 'POST', `/campaigns/${campaign.id}/${action}`, {
        version: campaign.version,
        ...(action === 'reject' ? { reason: 'Matrix rejection' } : {}),
      });
      expect(codeOf(reply)).toBe(forbidden);
      expect(await historyCounts()).toEqual(before);
    },
  );

  it('allows customer opt-out even when the campaign plan is disabled', async () => {
    expect(
      codeOf(
        await hit('noPlan', 'POST', `/customers/${planlessCustomer}/opt-out`, {
          reasonCode: 'customer_request',
        }),
      ),
    ).toBe('200');
  });
});

describe('S6 lists apply scope and tenant isolation', () => {
  it.each(['campaigns', 'segments'] as const)(
    '%s lists never include another tenant or branch',
    async (kind) => {
      const owner = await hit('owner', 'GET', `/${kind}?limit=50`);
      const manager = await hit('mgrQ1', 'GET', `/${kind}?limit=50`);
      const foreign = await hit('foreign', 'GET', `/${kind}?limit=50`);
      for (const reply of [owner, manager, foreign]) expect(codeOf(reply), reply.text).toBe('200');
      const ownerItems = json(owner.text).items as { id: string; branchId: string | null }[];
      const managerItems = json(manager.text).items as { id: string; branchId: string | null }[];
      const foreignItems = json(foreign.text).items as { id: string }[];
      const q1Ids =
        kind === 'campaigns'
          ? [
              campaigns.draft.id,
              campaigns.pending_approval.id,
              campaigns.paused.id,
              campaigns.scheduled.id,
            ]
          : [segments.q1];
      const q3Id = kind === 'campaigns' ? campaigns.q3.id : segments.q3;
      expect(ownerItems.map(({ id }) => id)).toEqual(expect.arrayContaining([...q1Ids, q3Id]));
      expect(managerItems.map(({ id }) => id)).toEqual(expect.arrayContaining(q1Ids));
      expect(managerItems.every(({ branchId }) => branchId === world.a.q1)).toBe(true);
      expect(managerItems.map(({ id }) => id)).not.toContain(q3Id);
      if (kind === 'segments') {
        expect(ownerItems.map(({ id }) => id)).toContain(segments.chain);
        expect(managerItems.map(({ id }) => id)).not.toContain(segments.chain);
      }
      for (const { id } of ownerItems) {
        expect(foreignItems.map((item) => item.id)).not.toContain(id);
        expect(foreign.text).not.toContain(id);
      }
    },
  );
});
