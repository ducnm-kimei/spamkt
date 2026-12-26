// S7-06c/S7-09c: continuous drafts over real HTTP/Postgres. Merged producers are available;
// valid configurations whose producer is still gated answer 422 and write nothing.
import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import type { OpenAPIObject } from '@nestjs/swagger';
import { createLogger } from '@spamkt/logger';
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  branches,
  branchServices,
  rolePermissions,
  roles,
  userBranchRoles,
} from '../../src/db/schema/index.js';
import type { AuditContext } from '../../src/modules/audit/audit-entry.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import type { CampaignRow } from '../../src/modules/campaign/campaign.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { createOpenApiDocument } from '../../src/platform/openapi/document.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { giveCampaignPlan } from '../support/campaign-plan.js';
import { send } from '../support/http.js';
import {
  codeOf,
  config,
  json,
  type Server,
  type SignedIn,
  signedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Key = 'owner' | 'ma' | 'mb' | 'sa' | 'creator' | 'rv' | 'foreign' | 'noPlan';
type Body = Record<string, unknown>;
type DraftConfig = {
  name: string;
  segmentId: string | null;
  trigger: shared.CampaignTrigger;
  steps: shared.CampaignStep[];
  endsAt: string;
};
/** Dormant helpers of campaign-config.repository.ts, called by the service after the gate. */
interface ConfigRepository {
  insertContinuousDraft(
    tx: Tx,
    audit: AuditWriter,
    input: DraftConfig & {
      actorUserId: string;
      branchId: string;
      channelAccountIds: string[];
      kind: shared.CampaignContinuousKind;
      context?: AuditContext;
    },
  ): Promise<CampaignRow>;
  updateContinuousDraft(
    tx: Tx,
    audit: AuditWriter,
    input: {
      row: CampaignRow;
      version: number;
      next: DraftConfig;
      actorUserId: string;
      context?: AuditContext;
    },
  ): Promise<CampaignRow | undefined>;
}
/** Resolved per test: an absent helper fails only the helper tests, never the HTTP ones. */
async function configRepository(): Promise<ConfigRepository> {
  const mod =
    (await import('../../src/modules/campaign/campaign-config.repository.js')) as unknown as Partial<ConfigRepository>;
  expect(typeof mod.insertContinuousDraft).toBe('function');
  expect(typeof mod.updateContinuousDraft).toBe('function');
  return mod as ConfigRepository;
}

let server: Server;
let tenant: string;
let otherTenant: string;
let planless: string;
let A: string;
let B: string;
let accA: string;
let accB: string;
let accRemoved: string;
let foreignAccount: string;
let segA: string;
let segAll: string;
let segB: string;
let segBig: string;
let foreignSegment: string;
let svcA: string;
let svcA2: string;
let svcB: string;
let svcDisabled: string;
let svcArchived: string;
let svcUnlinked: string;
let foreignService: string;
let actors: Record<Key, SignedIn>;
const HOST = {
  a: `cc-${uuidv7()}.spa.localhost`,
  b: `cc-b-${uuidv7()}.spa.localhost`,
  c: `cc-c-${uuidv7()}.spa.localhost`,
};
const DAY = '2011-05-10';
const BIG_DAY = '2011-06-10';
const MINUTE = 60_000;
const DAY_MS = 86_400_000;
const hostOf = (key: Key) => (key === 'foreign' ? HOST.b : key === 'noPlan' ? HOST.c : HOST.a);
const call = (key: Key, method: string, url: string, body?: unknown) =>
  send(server.port, method, `${hostOf(key)}:${server.port}`, url, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const endIn = (ms: number) => new Date(Date.now() + ms).toISOString();
const STEP = { delayDays: 0, template: 'Chào {ten_khach}, {co_so} nhớ bạn.' };
const STEP2 = { delayDays: 7, template: 'Đặt lịch tại {link_dat_lich}' };
const TRIGGERS = {
  appointment_completed: { type: 'appointment_completed', serviceIds: null, delayMinutes: 60 },
  birthday: { type: 'birthday' },
  new_customer: { type: 'new_customer', delayMinutes: 60 },
  segment_entry: { type: 'segment_entry' },
  reactivation: { type: 'reactivation', inactiveDays: 60 },
  package_expiring: { type: 'package_expiring', daysBefore: 7 },
} as const;
const COMBOS: [shared.CampaignContinuousKind, keyof typeof TRIGGERS][] = [
  ['event', 'appointment_completed'],
  ['event', 'birthday'],
  ['event', 'new_customer'],
  ['drip', 'appointment_completed'],
  ['drip', 'birthday'],
  ['drip', 'new_customer'],
  ['drip', 'segment_entry'],
  ['reactivation', 'reactivation'],
];
const stepsOf = (kind: string) => (kind === 'drip' ? [STEP, STEP2] : [STEP]);
/** A complete, valid continuous create body (drip on a segment by default). */
const body = (extra: Body = {}): Body => ({
  name: `Liên tục ${uuidv7()}`,
  branchId: A,
  channelAccountId: accA,
  kind: 'drip',
  segmentId: segA,
  trigger: TRIGGERS.segment_entry,
  steps: [STEP, STEP2],
  endsAt: endIn(30 * DAY_MS),
  ...extra,
});
const without = (b: Body, key: string) => {
  const copy = { ...b };
  delete copy[key];
  return copy;
};
const createCode = async (key: Key, b: Body) => codeOf(await call(key, 'POST', '/campaigns', b));
const patchCode = async (key: Key, id: string, b: Body) =>
  codeOf(await call(key, 'PATCH', `/campaigns/${id}`, b));

/** Tenant-wide write effects of campaigns: counts only (never print rows: no content in output). */
const effects = () =>
  withTenant(tenant, async (tx) => {
    const r = await tx.execute<Record<string, number>>(sql`SELECT
      (SELECT count(*)::int FROM campaigns) AS campaigns,
      (SELECT coalesce(sum(version), 0)::int FROM campaigns) AS versions,
      (SELECT count(*)::int FROM campaign_status_history) AS history,
      (SELECT count(*)::int FROM audit_logs WHERE action LIKE 'campaign.%') AS audits,
      (SELECT count(*)::int FROM outbox_events WHERE event_type LIKE 'audit.campaign.%') AS outbox`);
    return r.rows[0]!;
  });
async function expectNoWrites(fn: () => Promise<void>) {
  const before = await effects();
  await fn();
  expect(await effects()).toEqual(before);
}
async function expectAvailability(
  type: shared.CampaignTriggerType,
  success: string,
  fn: () => Promise<string>,
) {
  if (shared.ENABLED_CONTINUOUS_TRIGGERS.includes(type)) expect(await fn()).toBe(success);
  else
    await expectNoWrites(async () => {
      expect(await fn()).toBe('422 CAMPAIGN_KIND_UNAVAILABLE');
    });
}

async function account(tenantId: string, branch: string, removed = false) {
  const id = uuidv7();
  await asOwnerTenant(tenantId, (c) =>
    c.query(
      `INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, lifecycle, desired_state, removed_at)
       VALUES ($1, $2, $3, 'zalo_personal', $4::text,
               CASE WHEN $4 = 'removed' THEN 'stopped' ELSE 'running' END,
               CASE WHEN $4 = 'removed' THEN now() END)`,
      [id, tenantId, branch, removed ? 'removed' : 'active'],
    ),
  );
  return id;
}
async function segment(branchId: string | null, day = DAY) {
  const r = await call('owner', 'POST', '/segments', {
    name: `Nhóm ${uuidv7()}`,
    branchId,
    filterVersion: 1,
    filter: { createdFrom: day, createdTo: day },
  });
  expect(r.status, r.text).toBe(201);
  return (json(r.text) as { id: string }).id;
}
/** A service of the catalogue, linked to `links` branches with branch_services.enabled. */
async function service(
  tenantId: string,
  links: [string, boolean][],
  status: 'active' | 'archived' = 'active',
) {
  const id = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes,
        status, archived_at)
      VALUES (${id}::uuid, ${tenantId}::uuid, ${`Dịch vụ ${id}`}, 30, 0, ${status},
        ${status === 'archived' ? sql`now()` : sql`NULL`})`);
    for (const [branchId, enabled] of links)
      await tx.insert(branchServices).values({ tenantId, branchId, serviceId: id, enabled });
  });
  return id;
}
/** A stored continuous draft (fixture rows: creating one over HTTP stays closed). */
async function storedDraft(
  kind: shared.CampaignContinuousKind,
  trigger: Body,
  o: { segmentId?: string | null; endsAt?: string | null; status?: string } = {},
) {
  const id = uuidv7();
  await asOwnerTenant(tenant, (pg) =>
    pg.query(
      `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name, status,
         segment_id, template, trigger, steps, ends_at, rejection_reason, created_by)
       VALUES ($1, $2, $3, $4, $5, 'Stored continuous', $6, $7, NULL, $8::jsonb, $9::jsonb,
         $10::timestamptz, CASE WHEN $6 = 'rejected' THEN 'Sai' END, $11)`,
      [
        id,
        tenant,
        A,
        accA,
        kind,
        o.status ?? 'draft',
        o.segmentId === undefined ? segA : o.segmentId,
        JSON.stringify(trigger),
        JSON.stringify(stepsOf(kind)),
        o.endsAt === undefined ? endIn(30 * DAY_MS) : o.endsAt,
        actors.creator.userId,
      ],
    ),
  );
  return id;
}
const versionOf = async (id: string) =>
  withTenant(tenant, async (tx) => {
    const r = await tx.execute<{ version: number }>(
      sql`SELECT version FROM campaigns WHERE id = ${id}::uuid`,
    );
    return r.rows[0]?.version;
  });

beforeAll(async () => {
  [tenant, otherTenant, planless] = [
    await createTestTenant(),
    await createTestTenant(),
    await createTestTenant(),
  ];
  await giveCampaignPlan(tenant);
  await giveCampaignPlan(otherTenant);
  await giveCampaignPlan(planless, false);
  const keys: Key[] = ['owner', 'ma', 'mb', 'sa', 'creator', 'rv', 'foreign', 'noPlan'];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys) {
    const t = key === 'foreign' ? otherTenant : key === 'noPlan' ? planless : tenant;
    entries.push([key, await signedIn(t, `Staff ${key}`)]);
  }
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [A, B] = [uuidv7(), uuidv7()];
  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values([
      { id: A, tenantId: tenant, name: 'A' },
      { id: B, tenantId: tenant, name: 'B' },
    ]);
    const ids = await seedSystemRoles(tx, tenant);
    const creatorRole = uuidv7();
    await tx.insert(roles).values({ id: creatorRole, tenantId: tenant, name: `C ${creatorRole}` });
    await tx.insert(rolePermissions).values({
      tenantId: tenant,
      roleId: creatorRole,
      permissionKey: 'campaign.create',
      scope: 'branch',
    });
    for (const [key, roleId, branchId] of [
      ['owner', ids.owner, null],
      ['ma', ids.manager, A],
      ['mb', ids.manager, B],
      ['sa', ids.sale, A],
      ['creator', creatorRole, A],
      ['rv', ids.manager, A],
    ] as const)
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: tenant, userId: actors[key].userId, roleId, branchId });
  });
  for (const [t, key] of [
    [otherTenant, 'foreign'],
    [planless, 'noPlan'],
  ] as const)
    await withTenant(t, async (tx) => {
      const ids = await seedSystemRoles(tx, t);
      await tx.insert(userBranchRoles).values({
        tenantId: t,
        userId: actors[key].userId,
        roleId: ids.owner,
        branchId: null,
      });
    });
  [accA, accB, accRemoved] = [
    await account(tenant, A),
    await account(tenant, B),
    await account(tenant, A, true),
  ];
  const F = uuidv7();
  await withTenant(otherTenant, (tx) =>
    tx.insert(branches).values({ id: F, tenantId: otherTenant, name: 'F' }),
  );
  foreignAccount = await account(otherTenant, F);
  foreignSegment = uuidv7();
  await asOwnerTenant(otherTenant, (c) =>
    c.query(
      `INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by)
       VALUES ($1, $2, $3, 'Foreign', '{}'::jsonb, 1, $4)`,
      [foreignSegment, otherTenant, F, actors.foreign.userId],
    ),
  );
  svcA = await service(tenant, [[A, true]]);
  svcA2 = await service(tenant, [
    [A, true],
    [B, true],
  ]);
  svcB = await service(tenant, [[B, true]]);
  svcDisabled = await service(tenant, [
    [A, false],
    [B, true],
  ]);
  svcArchived = await service(tenant, [[A, true]], 'archived');
  svcUnlinked = await service(tenant, []);
  foreignService = await service(otherTenant, [[F, true]]);
  // 5001 CRM customers with a user thread on accA: above the one-shot broadcast audience cap.
  await withTenant(tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, created_at, full_name, provisional)
      SELECT gen_random_uuid(), ${tenant}::uuid, 'manual',
        ${`${BIG_DAY}T05:00:00Z`}::timestamptz, 'Bulk ' || g, false
      FROM generate_series(1, 5001) g`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      SELECT gen_random_uuid(), ${tenant}::uuid, ${A}::uuid, ${accA}::uuid, c.id, 'user',
        'thr-' || c.id::text, 'open', now(), now()
      FROM customers c WHERE c.created_at = ${`${BIG_DAY}T05:00:00Z`}::timestamptz`);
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
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
  segA = await segment(A);
  segAll = await segment(null);
  segB = await segment(B);
  segBig = await segment(A, BIG_DAY);
}, 120_000);
afterEach(() => {
  vi.useRealTimers();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('continuous create: end date (validation clock = server now)', () => {
  it('requires an end date even on a draft', async () => {
    await expectNoWrites(async () => {
      expect(await createCode('ma', without(body(), 'endsAt'))).toBe('422 END_DATE_REQUIRED');
      expect(await createCode('ma', body({ endsAt: null }))).toBe('422 END_DATE_REQUIRED');
    });
  });

  it('refuses a malformed, past or more than 90 days end; accepts exactly 90 days', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    await expectNoWrites(async () => {
      for (const endsAt of [
        'not-a-date',
        '2030-13-01T00:00:00Z',
        endIn(-MINUTE),
        endIn(0),
        endIn(90 * DAY_MS + 1),
      ])
        expect(await createCode('ma', body({ endsAt })), endsAt).toBe('422 END_DATE_INVALID');
    });
    expect(await createCode('ma', body({ endsAt: endIn(90 * DAY_MS) }))).toBe('201');
  });

  it('accepts no start time: activation owns it', async () => {
    expect(await createCode('ma', body({ startsAt: endIn(DAY_MS) }))).toBe('400 BAD_REQUEST');
    expect(await createCode('ma', body({ startsAt: null }))).toBe('400 BAD_REQUEST');
  });
});

describe('continuous create: producer rollout gate', () => {
  it('creates enabled kind/trigger pairs and leaves gated configurations unwritten', async () => {
    for (const [kind, type] of COMBOS)
      await expectAvailability(type, '201', () =>
        createCode(
          'ma',
          body({
            kind,
            trigger: TRIGGERS[type],
            steps: stepsOf(kind),
            segmentId: type === 'segment_entry' ? segA : null,
          }),
        ),
      );
    // A tenant-wide segment is visible to the owner only (the manager gets 404, see below).
    await expectAvailability('appointment_completed', '201', () =>
      createCode(
        'owner',
        body({
          kind: 'event',
          trigger: {
            type: 'appointment_completed',
            serviceIds: [svcA, svcA2],
            delayMinutes: 43200,
          },
          steps: [STEP],
          segmentId: segAll,
        }),
      ),
    );
    expect(
      await createCode(
        'ma',
        without(
          body({ kind: 'reactivation', trigger: TRIGGERS.reactivation, steps: [STEP] }),
          'segmentId',
        ),
      ),
    ).toBe('201');
  });

  it('answers 422 CAMPAIGN_KIND_UNAVAILABLE for an unknown kind', async () => {
    await expectNoWrites(async () => {
      expect(await createCode('ma', body({ kind: 'sms' }))).toBe('422 CAMPAIGN_KIND_UNAVAILABLE');
    });
  });

  it('applies no one-shot audience cap to a continuous draft of more than 5000 customers', async () => {
    expect(await createCode('ma', body({ segmentId: segBig }))).toBe('201');
  });

  it('keeps the broadcast create unchanged', async () => {
    const r = await call('ma', 'POST', '/campaigns', {
      name: `Broadcast ${uuidv7()}`,
      branchId: A,
      channelAccountId: accA,
      segmentId: segA,
      template: 'Chào {ten_khach}',
      startsAt: null,
    });
    expect(r.status, r.text).toBe(201);
    expect(json(r.text)).toMatchObject({ kind: 'broadcast', status: 'draft' });
    expect(
      await createCode('ma', {
        name: 'Broadcast without segment',
        branchId: A,
        channelAccountId: accA,
        template: 'Chào',
        startsAt: null,
      }),
    ).toBe('400 BAD_REQUEST');
  });
});

describe('continuous create: trigger, steps, template', () => {
  const at = (trigger: Body) => body({ kind: 'event', trigger, steps: [STEP], segmentId: null });
  const appointment = (o: Body) =>
    at({ type: 'appointment_completed', serviceIds: null, delayMinutes: 60, ...o });

  it('refuses out-of-range triggers and unavailable kind/trigger pairs', async () => {
    await expectNoWrites(async () => {
      for (const [label, b] of [
        ['delay 59', appointment({ delayMinutes: 59 })],
        ['delay 43201', appointment({ delayMinutes: 43201 })],
        ['delay 90.5', appointment({ delayMinutes: 90.5 })],
        ['no services', appointment({ serviceIds: [] })],
        ['51 services', appointment({ serviceIds: Array.from({ length: 51 }, () => uuidv7()) })],
        ['new customer 59', at({ type: 'new_customer', delayMinutes: 59 })],
        ['new customer 10081', at({ type: 'new_customer', delayMinutes: 10081 })],
        ['unknown trigger', at({ type: 'anniversary' })],
        [
          'inactive 29',
          body({
            kind: 'reactivation',
            trigger: { type: 'reactivation', inactiveDays: 29 },
            steps: [STEP],
          }),
        ],
        [
          'inactive 366',
          body({
            kind: 'reactivation',
            trigger: { type: 'reactivation', inactiveDays: 366 },
            steps: [STEP],
          }),
        ],
        ['segment entry without segment', body({ segmentId: null })],
        ['segment entry, segment omitted', without(body(), 'segmentId')],
        ['no trigger', without(body(), 'trigger')],
      ] as const)
        expect(await createCode('ma', b), label).toBe('422 TRIGGER_INVALID');
      for (const b of [
        at({ type: 'segment_entry' }),
        at({ type: 'reactivation', inactiveDays: 60 }),
        body({ kind: 'reactivation', trigger: TRIGGERS.birthday, steps: [STEP] }),
      ])
        expect(await createCode('ma', b)).toBe('422 CAMPAIGN_KIND_UNAVAILABLE');
    });
  });

  it('refuses services not enabled and active at this exact branch, or repeated (TRIGGER_INVALID)', async () => {
    await expectNoWrites(async () => {
      for (const [label, serviceIds] of [
        ['other branch', [svcA, svcB]],
        ['disabled here', [svcDisabled]],
        ['archived', [svcArchived]],
        ['no branch link', [svcUnlinked]],
        ['other tenant', [foreignService]],
        ['unknown', [uuidv7()]],
        ['duplicate', [svcA, svcA]],
        ['duplicate case', [svcA, svcA.toUpperCase()]],
      ] as const)
        expect(await createCode('ma', appointment({ serviceIds })), label).toBe(
          '422 TRIGGER_INVALID',
        );
    });
    // svcA2 and svcDisabled are enabled at B: the same lists pass there (owner, B account).
    await expectAvailability('appointment_completed', '201', () =>
      createCode('owner', {
        ...appointment({ serviceIds: [svcA2, svcDisabled, svcB] }),
        branchId: B,
        channelAccountId: accB,
      }),
    );
  });

  it('separates step structure (STEPS_INVALID) from step text (TEMPLATE_INVALID)', async () => {
    const drip = (steps: unknown) => body({ steps });
    const event = (steps: unknown) => ({ ...at({ type: 'birthday' }), steps });
    await expectNoWrites(async () => {
      for (const [label, b] of [
        ['drip 1 step', drip([STEP])],
        ['drip 6 steps', drip(Array.from({ length: 6 }, () => STEP))],
        ['drip 0 steps', drip([])],
        ['delay 61', drip([STEP, { ...STEP2, delayDays: 61 }])],
        ['delay -1', drip([STEP, { ...STEP2, delayDays: -1 }])],
        ['delay 1.5', drip([STEP, { ...STEP2, delayDays: 1.5 }])],
        ['no template', drip([STEP, { delayDays: 3 }])],
        ['template not text', drip([STEP, { delayDays: 3, template: 7 }])],
        ['steps not a list', drip('Chào')],
        ['event 2 steps', event([STEP, STEP])],
        ['event delayed', event([{ ...STEP, delayDays: 1 }])],
        ['no steps', without(body(), 'steps')],
      ] as const)
        expect(await createCode('ma', b), label).toBe('422 STEPS_INVALID');
      for (const [label, template] of [
        ['unknown variable', 'Chào {la}'],
        ['empty', ''],
        ['too long', 'a'.repeat(1001)],
      ] as const) {
        expect(await createCode('ma', drip([STEP, { ...STEP2, template }])), label).toBe(
          '422 TEMPLATE_INVALID',
        );
        expect(await createCode('ma', event([{ ...STEP, template }])), label).toBe(
          '422 TEMPLATE_INVALID',
        );
      }
    });
  });

  it('refuses customer selection and immutable keys at the root or nested (400)', async () => {
    await expectNoWrites(async () => {
      for (const extra of [
        { customerIds: [uuidv7()] },
        { phones: ['0901234567'] },
        { zaloIds: ['123'] },
        { importId: uuidv7() },
        { template: 'Chào' },
        { status: 'running' },
        { approvedBy: actors.ma.userId },
        { filterSnapshot: {} },
        { rulesSnapshot: {} },
        { version: 1 },
      ])
        expect(await createCode('ma', body(extra)), Object.keys(extra)[0]).toBe('400 BAD_REQUEST');
      for (const b of [
        body({ trigger: { type: 'segment_entry', customerIds: [uuidv7()] } }),
        body({ trigger: { type: 'birthday', phone: '0901234567' } }),
        appointment({ zaloId: '123' }),
        body({ steps: [STEP, { ...STEP2, customerId: uuidv7() }] }),
        body({ steps: [STEP, { ...STEP2, importId: uuidv7() }] }),
      ])
        expect(await createCode('ma', b)).toBe('400 BAD_REQUEST');
    });
  });
});

describe('continuous create: access, scope, channel and segment', () => {
  it('checks permission, branch scope and tenant before the configuration', async () => {
    expect(await createCode('creator', body())).toBe('201');
    await expectNoWrites(async () => {
      expect(await createCode('sa', body())).toBe('403 PERMISSION_DENIED');
      expect(await createCode('sa', without(body(), 'endsAt'))).toBe('403 PERMISSION_DENIED');
      expect(await createCode('mb', body())).toBe('404 NOT_FOUND');
      expect(await createCode('mb', without(body(), 'endsAt'))).toBe('404 NOT_FOUND');
      expect(await createCode('foreign', body())).toBe('404 NOT_FOUND');
      expect(await createCode('noPlan', body())).toBe('403 CAMPAIGN_DISABLED');
    });
  });

  it('rechecks the current grant after login', async () => {
    expect(await createCode('rv', body())).toBe('201');
    await withTenant(tenant, (tx) =>
      tx.execute(sql`DELETE FROM user_branch_roles WHERE user_id = ${actors.rv.userId}::uuid`),
    );
    expect(await createCode('rv', body())).toBe('403 PERMISSION_DENIED');
  });

  it('hides segments of another branch, outside scope or tenant (404)', async () => {
    await expectNoWrites(async () => {
      expect(await createCode('ma', body({ segmentId: segB }))).toBe('404 NOT_FOUND');
      expect(await createCode('ma', body({ segmentId: segAll }))).toBe('404 NOT_FOUND');
      expect(await createCode('ma', body({ segmentId: foreignSegment }))).toBe('404 NOT_FOUND');
      expect(await createCode('ma', body({ segmentId: uuidv7() }))).toBe('404 NOT_FOUND');
    });
    expect(await createCode('owner', body({ segmentId: segAll }))).toBe('201');
  });

  it('refuses an account removed, of another branch or tenant (CAMPAIGN_CHANNEL_UNAVAILABLE)', async () => {
    await expectNoWrites(async () => {
      for (const channelAccountId of [accB, accRemoved, foreignAccount, uuidv7()])
        expect(await createCode('ma', body({ channelAccountId }))).toBe(
          '422 CAMPAIGN_CHANNEL_UNAVAILABLE',
        );
    });
  });

  // S15-08b (ADR 0003 M11): an account set selectable in the creator's campaign.create scope.
  const setBody = (ids: string[], extra: Body = {}) =>
    body({ channelAccountId: undefined, channelAccountIds: ids, ...extra });
  const createdSet = async (key: Key, b: Body) => {
    const r = await call(key, 'POST', '/campaigns', b);
    expect(r.status, r.text).toBe(201);
    return json(r.text) as unknown as {
      id: string;
      channelAccountId: string;
      channelAccountIds: string[];
    };
  };

  it('owner (all) creates with accounts of two branches; old body gives a one-account set', async () => {
    const c = await createdSet('owner', setBody([accA, accB]));
    expect(c.channelAccountId).toBe(accA);
    expect(c.channelAccountIds).toEqual([accA, accB]);
    expect((await createdSet('ma', body())).channelAccountIds).toEqual([accA]);
  });

  it('a branch manager selects an account of branch B also linked to A', async () => {
    const linked = await account(tenant, B);
    await withTenant(tenant, (tx) =>
      tx.execute(sql`INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id)
        VALUES (${tenant}, ${linked}, ${A})`),
    );
    expect((await createdSet('ma', setBody([linked, accA]))).channelAccountIds).toEqual([
      linked,
      accA,
    ]);
  });

  it('refuses a set with any account outside the scope, tenant or lifecycle (422, no write)', async () => {
    await expectNoWrites(async () => {
      for (const other of [accB, accRemoved, foreignAccount, uuidv7()])
        expect(await createCode('ma', setBody([accA, other]))).toBe(
          '422 CAMPAIGN_CHANNEL_UNAVAILABLE',
        );
      expect(await createCode('sa', setBody([accA]))).toBe('403 PERMISSION_DENIED');
      expect(await createCode('ma', setBody([accA], { branchId: B }))).toBe('404 NOT_FOUND');
      expect(await createCode('ma', body({ channelAccountIds: [accA] }))).toBe('400 BAD_REQUEST');
    });
  });

  it('an editor must cover every account of the stored set (422 otherwise)', async () => {
    const c = await createdSet('owner', setBody([accA, accB]));
    await expectNoWrites(async () => {
      expect(await patchCode('ma', c.id, { version: 1, name: 'Đổi tên' })).toBe(
        '422 CAMPAIGN_CHANNEL_UNAVAILABLE',
      );
    });
    expect(await patchCode('owner', c.id, { version: 1, name: 'Đổi tên' })).toBe('200');
  });
});

describe('continuous edit (PATCH): merged with the stored row, then validated and gated', () => {
  it('edits enabled merged configurations and leaves gated configurations unchanged', async () => {
    for (const [kind, type] of COMBOS) {
      const id = await storedDraft(
        kind,
        kind === 'reactivation' ? TRIGGERS.reactivation : TRIGGERS.birthday,
      );
      await expectAvailability(type, '200', () =>
        patchCode('ma', id, {
          version: 1,
          name: `Đổi tên ${type}`,
          trigger: TRIGGERS[type],
          ...(type === 'segment_entry' ? { segmentId: segA } : {}),
        }),
      );
    }
    const renamed = await storedDraft('event', TRIGGERS.birthday);
    expect(await patchCode('ma', renamed, { version: 1, name: 'Đổi tên' })).toBe('200');
  });

  it('validates the merged configuration: a stored draft without end date needs one', async () => {
    const id = await storedDraft('event', TRIGGERS.birthday, { endsAt: null });
    await expectNoWrites(async () => {
      expect(await patchCode('ma', id, { version: 1, name: 'Đổi tên' })).toBe(
        '422 END_DATE_REQUIRED',
      );
      expect(await patchCode('ma', id, { version: 1, endsAt: null })).toBe('422 END_DATE_REQUIRED');
      expect(await patchCode('ma', id, { version: 1, endsAt: endIn(91 * DAY_MS) })).toBe(
        '422 END_DATE_INVALID',
      );
    });
    expect(await patchCode('ma', id, { version: 1, endsAt: endIn(30 * DAY_MS) })).toBe('200');
  });

  it('validates trigger, steps, template and services against the stored kind and branch', async () => {
    const event = await storedDraft('event', TRIGGERS.birthday, { segmentId: null });
    const drip = await storedDraft('drip', TRIGGERS.birthday);
    await expectNoWrites(async () => {
      expect(await patchCode('ma', event, { version: 1, trigger: TRIGGERS.segment_entry })).toBe(
        '422 CAMPAIGN_KIND_UNAVAILABLE',
      );
      expect(
        await patchCode('ma', event, {
          version: 1,
          trigger: { type: 'appointment_completed', serviceIds: [svcB], delayMinutes: 60 },
        }),
      ).toBe('422 TRIGGER_INVALID');
      expect(await patchCode('ma', event, { version: 1, steps: [STEP, STEP2] })).toBe(
        '422 STEPS_INVALID',
      );
      expect(await patchCode('ma', drip, { version: 1, steps: [STEP] })).toBe('422 STEPS_INVALID');
      expect(
        await patchCode('ma', drip, { version: 1, steps: [STEP, { ...STEP2, template: '{la}' }] }),
      ).toBe('422 TEMPLATE_INVALID');
    });
  });

  it('clears an optional segment but not the segment of a segment entry', async () => {
    const optional = await storedDraft('drip', TRIGGERS.birthday);
    const entry = await storedDraft('drip', TRIGGERS.segment_entry);
    await expectNoWrites(async () => {
      expect(await patchCode('ma', entry, { version: 1, segmentId: null })).toBe(
        '422 TRIGGER_INVALID',
      );
      expect(await patchCode('ma', optional, { version: 1, segmentId: segB })).toBe(
        '404 NOT_FOUND',
      );
    });
    expect(await patchCode('ma', optional, { version: 1, segmentId: null })).toBe('200');
  });

  it('keeps a no-op unchanged and answers 409 to a stale version', async () => {
    const id = await storedDraft('drip', TRIGGERS.segment_entry);
    await expectNoWrites(async () => {
      const r = await call('ma', 'PATCH', `/campaigns/${id}`, { version: 1 });
      expect(r.status, r.text).toBe(200);
      expect(json(r.text)).toMatchObject({ id, version: 1, status: 'draft', kind: 'drip' });
      expect(await patchCode('ma', id, { version: 2, name: 'Đổi tên' })).toBe(
        '409 VERSION_CONFLICT',
      );
    });
    expect(await versionOf(id)).toBe(1);
  });

  it('refuses immutable and selection keys (400)', async () => {
    const id = await storedDraft('drip', TRIGGERS.segment_entry);
    await expectNoWrites(async () => {
      for (const extra of [
        { branchId: B },
        { channelAccountId: accB },
        { channelAccountIds: [accA] },
        { kind: 'event' },
        { status: 'running' },
        { approvedBy: actors.ma.userId },
        { approvedAt: endIn(0) },
        { filterSnapshot: {} },
        { rulesSnapshot: {} },
        { startsAt: endIn(DAY_MS) },
        { template: 'Chào' },
        { customerIds: [uuidv7()] },
        { phone: '0901234567' },
        { trigger: { type: 'segment_entry', zaloIds: ['1'] } },
        { steps: [STEP, { ...STEP2, customerIds: [uuidv7()] }] },
      ])
        expect(await patchCode('ma', id, { version: 1, ...extra }), Object.keys(extra)[0]).toBe(
          '400 BAD_REQUEST',
        );
    });
  });

  it('checks permission, scope and tenant on the stored row', async () => {
    const id = await storedDraft('drip', TRIGGERS.segment_entry);
    await expectNoWrites(async () => {
      expect(await patchCode('sa', id, { version: 1, name: 'x' })).toBe('403 PERMISSION_DENIED');
      expect(await patchCode('mb', id, { version: 1, name: 'x' })).toBe('404 NOT_FOUND');
      expect(await patchCode('foreign', id, { version: 1, name: 'x' })).toBe('404 NOT_FOUND');
      expect(await patchCode('noPlan', id, { version: 1, name: 'x' })).toBe(
        '403 CAMPAIGN_DISABLED',
      );
    });
    expect(await patchCode('creator', id, { version: 1, name: 'x' })).toBe('200');
  });

  it('opens valid lifecycle moves and still refuses approval directly from draft', async () => {
    for (const [action, expected] of [
      ['submit', '200'],
      ['approve', '409 INVALID_TRANSITION'],
      ['schedule', '200'],
    ]) {
      const id = await storedDraft('drip', TRIGGERS.segment_entry);
      const invoke = async () => {
        expect(
          codeOf(await call('owner', 'POST', `/campaigns/${id}/${action}`, { version: 1 })),
        ).toBe(expected);
      };
      if (action === 'approve') await expectNoWrites(invoke);
      else await invoke();
    }
  });
});

describe('dormant continuous draft helpers (real Postgres, real AuditWriter)', () => {
  const audit = new AuditWriter();
  const input = (o: Partial<DraftConfig> = {}) => ({
    actorUserId: actors.ma.userId,
    branchId: A,
    channelAccountIds: [accA],
    kind: 'drip' as const,
    name: `Helper ${uuidv7()}`,
    segmentId: segBig as string | null,
    trigger: {
      type: 'appointment_completed',
      serviceIds: [svcA],
      delayMinutes: 90,
    } as shared.CampaignTrigger,
    steps: [STEP, STEP2],
    endsAt: '2031-01-15T02:03:04.567Z',
    ...o,
  });
  const stored = (id: string) =>
    withTenant(tenant, async (tx) => ({
      row: (
        await tx.execute<Record<string, unknown>>(sql`SELECT kind, status, version, template,
            segment_id::text AS segment, trigger, steps, starts_at,
            to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ends,
            filter_snapshot, rules_snapshot, approved_at
          FROM campaigns WHERE id = ${id}::uuid`)
      ).rows[0],
      history: (
        await tx.execute(sql`SELECT from_status, to_status, actor_user_id::text AS actor
          FROM campaign_status_history WHERE campaign_id = ${id}::uuid`)
      ).rows,
      audits: (
        await tx.execute<{
          action: string;
          after: Record<string, unknown>;
        }>(sql`SELECT action, after
          FROM audit_logs WHERE object_id = ${id}::uuid ORDER BY created_at, id`)
      ).rows,
      outbox: (
        await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM outbox_events
          WHERE event_type LIKE 'audit.campaign.%' AND payload->'object'->>'id' = ${id}`)
      ).rows[0]!.n,
      enrollments: (
        await tx.execute<{ n: number }>(sql`SELECT
          (SELECT count(*) FROM campaign_enrollments WHERE campaign_id = ${id}::uuid)
          + (SELECT count(*) FROM campaign_recipients WHERE campaign_id = ${id}::uuid) AS n`)
      ).rows[0]!.n,
    }));

  it('inserts a draft with JSON config, NULL template/start, history and audit in one transaction', async () => {
    const repo = await configRepository();
    const i = input();
    const row = await withTenant(tenant, (tx) => repo.insertContinuousDraft(tx, audit, i));
    expect(row).toMatchObject({
      kind: 'drip',
      status: 'draft',
      version: 1,
      template: null,
      segmentId: segBig,
      startsAt: null,
      endsAt: i.endsAt,
      trigger: i.trigger,
      steps: i.steps,
    });
    const s = await stored(row.id);
    expect(s.row).toEqual({
      kind: 'drip',
      status: 'draft',
      version: 1,
      template: null,
      segment: segBig,
      trigger: i.trigger,
      steps: i.steps,
      starts_at: null,
      ends: i.endsAt,
      filter_snapshot: null,
      rules_snapshot: null,
      approved_at: null,
    });
    expect(s.history).toEqual([{ from_status: null, to_status: 'draft', actor: actors.ma.userId }]);
    expect(s.audits.map((a) => a.action)).toEqual(['campaign.created']);
    expect(s.audits[0]!.after).toEqual({ kind: 'drip', branchIds: [A] });
    expect(s.outbox).toBe(1);
    expect(Number(s.enrollments)).toBe(0);
  });

  it('stores a NULL segment for an optional segment', async () => {
    const repo = await configRepository();
    const i = input({ segmentId: null, trigger: { type: 'birthday' }, steps: [STEP, STEP2] });
    const row = await withTenant(tenant, (tx) => repo.insertContinuousDraft(tx, audit, i));
    expect((await stored(row.id)).row).toMatchObject({
      segment: null,
      trigger: { type: 'birthday' },
    });
  });

  it('rolls back the draft and its history when the real AuditWriter rejects the entry', async () => {
    const repo = await configRepository();
    class RejectingAudit extends AuditWriter {
      override record(tx: Tx, entry: Parameters<AuditWriter['record']>[1]) {
        return super.record(tx, {
          ...entry,
          actor: { kind: 'user', id: 'not-a-uuid' },
        } as typeof entry);
      }
    }
    const i = input();
    const before = await effects();
    await expect(
      withTenant(tenant, (tx) => repo.insertContinuousDraft(tx, new RejectingAudit(), i)),
    ).rejects.toThrow();
    expect(await effects()).toEqual(before);
    const named = await withTenant(
      tenant,
      async (tx) =>
        (
          await tx.execute<{ n: number }>(
            sql`SELECT count(*)::int AS n FROM campaigns WHERE name = ${i.name}`,
          )
        ).rows[0]!.n,
    );
    expect(named).toBe(0);
  });

  it('edits a draft with CAS and change markers only; no-op and stale version write nothing', async () => {
    const repo = await configRepository();
    const i = input();
    const row = await withTenant(tenant, (tx) => repo.insertContinuousDraft(tx, audit, i));
    const same = {
      name: i.name,
      segmentId: i.segmentId,
      trigger: i.trigger,
      steps: i.steps,
      endsAt: i.endsAt,
    };
    const before = await effects();
    const noop = await withTenant(tenant, (tx) =>
      repo.updateContinuousDraft(tx, audit, {
        row,
        version: 1,
        next: same,
        actorUserId: actors.ma.userId,
      }),
    );
    expect(noop).toMatchObject({ id: row.id, version: 1 });
    expect(await effects()).toEqual(before);
    const next = {
      ...same,
      name: `${i.name} 2`,
      segmentId: null,
      trigger: { type: 'new_customer', delayMinutes: 120 } as const,
      steps: [STEP, { ...STEP2, delayDays: 14 }],
      endsAt: '2031-01-20T00:00:00.001Z',
    };
    expect(
      await withTenant(tenant, (tx) =>
        repo.updateContinuousDraft(tx, audit, {
          row,
          version: 2,
          next,
          actorUserId: actors.ma.userId,
        }),
      ),
    ).toBeUndefined();
    expect(await effects()).toEqual(before);
    const saved = await withTenant(tenant, (tx) =>
      repo.updateContinuousDraft(tx, audit, {
        row,
        version: 1,
        next,
        actorUserId: actors.ma.userId,
      }),
    );
    expect(saved).toMatchObject({
      status: 'draft',
      version: 2,
      segmentId: null,
      trigger: next.trigger,
      steps: next.steps,
      endsAt: next.endsAt,
    });
    const s = await stored(row.id);
    expect(s.row).toMatchObject({
      kind: 'drip',
      status: 'draft',
      version: 2,
      template: null,
      segment: null,
      starts_at: null,
    });
    expect(s.history).toHaveLength(1);
    expect(s.audits.map((a) => a.action)).toEqual(['campaign.created', 'campaign.config_changed']);
    expect(s.audits[1]!.after).toEqual({
      name: 'changed',
      audience: 'changed',
      trigger: 'changed',
      steps: 'changed',
      endsAt: 'changed',
    });
    expect(s.outbox).toBe(2);
  });
});

describe('OpenAPI: strict continuous request bodies', () => {
  type Schema = {
    $ref?: string;
    type?: string;
    enum?: unknown[];
    properties?: Record<string, Schema>;
    additionalProperties?: unknown;
    items?: Schema;
    allOf?: Schema[];
    oneOf?: Schema[];
    anyOf?: Schema[];
  };
  const deref = (doc: OpenAPIObject, s: Schema): Schema =>
    s.$ref === undefined
      ? s
      : deref(doc, doc.components!.schemas![s.$ref.split('/').at(-1)!] as Schema);
  /** Every object schema reachable from `root`, with the property name that led to it. */
  function objects(
    doc: OpenAPIObject,
    root: Schema | undefined,
    via = '',
    out: [string, Schema][] = [],
  ) {
    if (root === undefined) return out;
    const s = deref(doc, root);
    if (s.type === 'object' || s.properties !== undefined || s.additionalProperties !== undefined)
      out.push([via, s]);
    for (const [key, child] of Object.entries(s.properties ?? {})) objects(doc, child, key, out);
    if (s.items !== undefined) objects(doc, s.items, via, out);
    for (const child of [...(s.allOf ?? []), ...(s.oneOf ?? []), ...(s.anyOf ?? [])])
      objects(doc, child, via, out);
    return out;
  }
  const bodyOf = (doc: OpenAPIObject, path: string, method: 'post' | 'patch') =>
    (
      doc.paths[path]?.[method] as
        { requestBody?: { content?: Record<string, { schema?: Schema }> } } | undefined
    )?.requestBody?.content?.['application/json']?.schema;
  const keysUnder = (found: [string, Schema][], via: string) =>
    new Set(found.filter(([v]) => v === via).flatMap(([, s]) => Object.keys(s.properties ?? {})));

  it('allowlists every nested property of create and patch, with no opaque object', async () => {
    const doc = await createOpenApiDocument();
    for (const [path, method, root] of [
      [
        '/campaigns',
        'post',
        [
          'name',
          'branchId',
          'channelAccountId',
          'channelAccountIds',
          'segmentId',
          'template',
          'startsAt',
          'kind',
          'trigger',
          'steps',
          'endsAt',
          'audienceOptions',
          'imageId',
        ],
      ],
      [
        '/campaigns/{id}',
        'patch',
        [
          'version',
          'name',
          'segmentId',
          'template',
          'startsAt',
          'trigger',
          'steps',
          'endsAt',
          'audienceOptions',
          'imageId',
        ],
      ],
    ] as const) {
      const found = objects(doc, bodyOf(doc, path, method));
      expect(found.length, path).toBeGreaterThan(0);
      for (const [via, s] of found) {
        expect(s.additionalProperties ?? false, `${path} ${via}`).toBe(false);
        expect(Object.keys(s.properties ?? {}).length, `${path} ${via}`).toBeGreaterThan(0);
      }
      expect([...keysUnder(found, '')].sort(), path).toEqual([...root].sort());
      expect([...keysUnder(found, 'trigger')].sort(), path).toEqual(
        ['daysBefore', 'delayMinutes', 'inactiveDays', 'serviceIds', 'type'].sort(),
      );
      expect([...keysUnder(found, 'steps')].sort(), path).toEqual(['delayDays', 'template']);
      expect([...keysUnder(found, 'audienceOptions')].sort(), path).toEqual([
        'includeOpenConversations',
        'includeRecentContacts',
        'lookupUnknown',
        'messageFirst',
      ]);
      const types = found
        .filter(([v]) => v === 'trigger')
        .flatMap(([, s]) => (deref(doc, s.properties?.['type'] ?? {}).enum ?? []) as string[]);
      expect([...new Set(types)].sort(), path).toEqual(Object.keys(TRIGGERS).sort());
    }
  });
});
