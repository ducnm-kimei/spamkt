// S7-06e: read-only continuous eligibility through the real service, Postgres and current RBAC.
// Import the existing module namespace: an absent future provider fails an assertion, not an import.
import 'reflect-metadata';
import { createLogger } from '@spamkt/logger';
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { effectiveOf } from '../../src/modules/booking/booking-access.js';
import * as eligibilityRepo from '../../src/modules/campaign/campaign-eligibility.repository.js';
import * as campaignModule from '../../src/modules/campaign/campaign.module.js';
import { countRecipientCandidates } from '../../src/modules/campaign/campaign.repository.js';
import {
  campaignAudienceWhere,
  creatorAudienceWhere,
} from '../../src/modules/campaign/campaign-scope.js';
import { whereFragment } from '../../src/modules/campaign/segment-preview.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { giveCampaignPlan } from '../support/campaign-plan.js';
import { countStatements } from '../support/count-statements.js';
import { config, type SignedIn, signedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Key =
  'owner' | 'branch' | 'none' | 'revoked' | 'noView' | 'assigned' | 'report' | 'foreign' | 'noPlan';
type Preview = shared.CampaignEligibilityPreviewDto;
interface EligibilityService {
  preview(actor: { tenantId: string; userId: string }, raw: unknown): Promise<Preview>;
}
let app: Awaited<ReturnType<typeof createApp>>;
let tenant: string;
let foreignTenant: string;
let planless: string;
let A: string;
let B: string;
let accountA: string;
let accountB: string;
let foreignAccount: string;
let foreignBranch: string;
let planlessAccount: string;
let planlessBranch: string;
let removedAccount: string;
let revokedRole: string;
let treatment: string;
let actors: Record<Key, SignedIn>;
const logs: string[] = [];
const DAY = 86_400_000;
const HOUR = 3_600_000;
// Future fixtures survive SQL's real-clock contact prefilters; decisions must use the explicit clock.
const LOCAL_DAY = new Date(Date.now() + 7 * HOUR + 2 * DAY).toISOString().slice(0, 10);
const NOW = Date.parse(`${LOCAL_DAY}T10:00:00+07:00`);
const iso = (ms: number) => new Date(ms).toISOString();
const REASONS = [
  'no_thread',
  'opted_out',
  'open_conversation',
  'recent_contact',
  'frequency_cap',
] as const;

function service(): EligibilityService {
  const providers = Reflect.getMetadata('providers', campaignModule.CampaignModule) as unknown[];
  const provider = providers.find(
    (value): value is new (...args: never[]) => EligibilityService =>
      typeof value === 'function' && value.name === 'CampaignEligibilityService',
  );
  expect(
    provider,
    'CampaignModule must register CampaignEligibilityService as a provider',
  ).toBeDefined();
  return app.get<EligibilityService>(provider!);
}
const tenantOf = (key: Key) =>
  key === 'foreign' ? foreignTenant : key === 'noPlan' ? planless : tenant;
const body = (segmentId?: string) => ({
  branchId: A,
  channelAccountId: accountA,
  kind: 'reactivation',
  trigger: { type: 'reactivation' },
  ...(segmentId === undefined ? {} : { segmentId }),
});
const entry = (segmentId: string) => ({
  ...body(segmentId),
  kind: 'drip',
  trigger: { type: 'segment_entry' },
});
async function preview(key: Key, raw: unknown, now = NOW): Promise<Preview> {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const result = await service().preview(
      { tenantId: tenantOf(key), userId: actors[key].userId },
      raw,
    );
    expect(shared.campaignEligibilityPreviewDtoSchema.parse(result)).toEqual(result);
    expect(result.exclusions.map(({ reason }) => reason)).toEqual(REASONS);
    expect(result.afterExclusions + result.exclusions.reduce((n, item) => n + item.count, 0)).toBe(
      result.total,
    );
    return result;
  } finally {
    clock.mockRestore();
  }
}
const rejects = (key: Key, raw: unknown, status: number, code: string) =>
  expect(preview(key, raw)).rejects.toMatchObject({ status, code });
const bucket = (p: Preview, reason: string) =>
  p.exclusions.find((item) => item.reason === reason)?.count;
const sampleIds = (p: Preview) => p.sample?.map(({ id }) => id).sort();

async function account(branch: string, t = tenant, removed = false) {
  const id = uuid();
  await asOwnerTenant(t, (client) =>
    client.query(
      `INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, lifecycle, desired_state, removed_at)
     VALUES ($1, $2, $3, 'zalo_personal', $4::text,
       CASE WHEN $4 = 'removed' THEN 'stopped' ELSE 'running' END,
       CASE WHEN $4 = 'removed' THEN now() END)`,
      [id, t, branch, removed ? 'removed' : 'active'],
    ),
  );
  return id;
}
async function segment(filter: object, branch: string | null = A, t = tenant, version = 1) {
  const id = uuid();
  await withTenant(t, (tx) =>
    tx.execute(sql`INSERT INTO segments
    (id, tenant_id, branch_id, name, filter, filter_version, created_by)
    VALUES (${id}, ${t}, ${branch}::uuid, ${`Eligibility ${id}`}, ${JSON.stringify(filter)}::jsonb, ${version},
      ${t === foreignTenant ? actors.foreign.userId : actors.owner.userId})`),
  );
  return id;
}
let dayNo = 0;
async function world(extraFilter: object = {}) {
  service();
  const day = new Date(Date.UTC(2010, 0, 1 + dayNo++)).toISOString().slice(0, 10);
  const filter = { createdFrom: day, createdTo: day, ...extraFilter };
  const performer = await signedIn(tenant, 'Eligibility performer');
  await withTenant(tenant, (tx) =>
    tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
    VALUES (${tenant}, ${A}, ${performer.userId}), (${tenant}, ${B}, ${performer.userId})`),
  );
  return {
    at: `${day}T05:00:00Z`,
    filter,
    segment: await segment(filter),
    performer: performer.userId,
  };
}
type World = Awaited<ReturnType<typeof world>>;
async function thread(
  customerId: string,
  options: {
    account?: string;
    status?: string;
    inboundAt?: number;
    contactAt?: number;
    origin?: 'staff' | 'other_device';
    type?: 'user' | 'group';
  } = {},
) {
  const id = uuid();
  const acc = options.account ?? accountA;
  const origin = options.origin ?? 'staff';
  const staff = origin === 'staff';
  await withTenant(tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
      customer_id, thread_type, thread_id, status, status_at, last_message_at, last_inbound_at)
      VALUES (${id}, ${tenant}, ${acc === accountB ? B : A}, ${acc}, ${options.type === 'group' ? null : customerId}::uuid,
        ${options.type ?? 'user'}, ${`eligibility-${id}`}, ${options.status ?? 'done'}, now(),
        now(),
        ${options.inboundAt === undefined ? null : iso(options.inboundAt)}::timestamptz)`);
    if (options.contactAt !== undefined)
      await tx.execute(sql`INSERT INTO messages
      (id, tenant_id, sent_at, conversation_id, channel_account_id, direction, origin, msg_type,
        content_kind, text, external_message_id, zalo_msg_id, send_status, sent_by_user_id, received_at)
      VALUES (${uuid()}, ${tenant}, ${iso(options.contactAt)}::timestamptz, ${id}, ${acc}, 'outbound',
        ${origin}, 'webchat', 'text', 'Contact fixture', ${staff ? uuid() : null}::uuid,
        ${staff ? null : `provider-${uuid()}`}, ${staff ? 'sent' : null},
        ${staff ? actors.owner.userId : null}::uuid, ${iso(options.contactAt)}::timestamptz)`);
  });
  return id;
}
async function customer(
  w: World,
  options: {
    merged?: string;
    thread?: boolean;
    account?: string;
    name?: string | null;
    displayName?: string;
    phone?: string;
    tier?: string;
    source?: string;
  } = {},
) {
  const id = uuid();
  await withTenant(tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, created_at,
      full_name, display_name, birth_date, tier, merged_into_id, merged_at)
      VALUES (${id}, ${tenant}, ${options.source ?? 'manual'}, ${w.at}::timestamptz,
        ${options.name === undefined ? 'Eligibility customer' : options.name}, ${options.displayName ?? null},
        '1991-02-03'::date, ${options.tier ?? 'new'}, ${options.merged ?? null}::uuid,
        CASE WHEN ${options.merged ?? null}::uuid IS NULL THEN NULL ELSE now() END)`);
    if (options.phone !== undefined)
      await tx.execute(sql`INSERT INTO customer_identities
      (id, tenant_id, customer_id, kind, value, value_bidx)
      VALUES (${uuid()}, ${tenant}, ${id}, 'phone', ${options.phone}, decode(md5(${id}) || md5(${options.phone}), 'hex'))`);
  });
  if (options.thread !== false) await thread(id, { account: options.account });
  return id;
}
async function appointment(
  w: World,
  customerId: string,
  options: {
    status?: string;
    branch?: string;
    startsAt?: number;
    completedAt?: number | null;
    history?: number[];
  } = {},
) {
  const id = uuid();
  const status = options.status ?? 'completed';
  const starts = options.startsAt ?? NOW - 400 * DAY;
  await withTenant(tenant, (tx) =>
    tx.execute(sql`INSERT INTO appointments
    (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at,
      blocked_until, status, source, created_by, proposed_starts_at, proposed_ends_at, proposed_expires_at)
    VALUES (${id}, ${tenant}, ${customerId}, ${options.branch ?? A}, ${treatment}, ${w.performer},
      ${iso(starts)}::timestamptz, ${iso(starts + HOUR)}::timestamptz, ${iso(starts + HOUR)}::timestamptz,
      ${status}, 'staff', ${actors.owner.userId},
      ${status === 'proposed' ? iso(NOW + DAY) : null}::timestamptz,
      ${status === 'proposed' ? iso(NOW + DAY + HOUR) : null}::timestamptz,
      ${status === 'proposed' ? iso(NOW + HOUR) : null}::timestamptz)`),
  );
  const history =
    options.history ??
    (options.completedAt === null ? [] : [options.completedAt ?? NOW - 90 * DAY]);
  // spa_app cannot forge append-only history timestamps. Only fixture setup uses the owner role.
  await asOwnerTenant(tenant, async (client) => {
    for (const at of history)
      await client.query(
        `INSERT INTO appointment_status_history
      (id, tenant_id, appointment_id, from_status, to_status, actor_kind, created_at)
      VALUES ($1, $2, $3, 'in_progress', 'completed', 'system', $4::timestamptz)`,
        [uuid(), tenant, id, iso(at)],
      );
  });
  return id;
}
const optOut = (id: string) =>
  withTenant(tenant, (tx) =>
    tx.execute(sql`INSERT INTO opt_outs
  (tenant_id, customer_id, status, source, changed_by, changed_at)
  VALUES (${tenant}, ${id}, 'opted_out', 'staff', ${actors.owner.userId}, now())`),
  );

async function priorRecipient(
  w: World,
  customerId: string,
  options: {
    kind?: 'broadcast' | 'event' | 'drip' | 'reactivation';
    status?: string;
    at?: number;
    step?: number;
    account?: string;
    reasonCode?: string;
    message?: boolean;
  } = {},
) {
  const id = uuid();
  const kind = options.kind ?? 'broadcast';
  const status = options.status ?? 'queued';
  const at = options.at ?? NOW - DAY;
  const hasMessage = options.message ?? status === 'sent';
  const reasonCode =
    options.reasonCode ?? (['failed', 'skipped'].includes(status) ? 'opted_out' : null);
  const continuous = kind !== 'broadcast';
  const trigger =
    kind === 'reactivation'
      ? { type: 'reactivation', inactiveDays: 60 }
      : kind === 'drip'
        ? { type: 'segment_entry' }
        : { type: 'new_customer', delayMinutes: 60 };
  const acc = options.account ?? accountB;
  const conversation = await thread(customerId, { account: acc });
  await withTenant(tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO campaigns
      (id, tenant_id, branch_id, channel_account_id, kind, name, segment_id, template, trigger, steps, ends_at, created_by)
      VALUES (${id}, ${tenant}, ${acc === accountB ? B : A}, ${acc}, ${kind}, 'Prior campaign', ${w.segment},
        ${continuous ? null : 'Hello'}, ${continuous ? JSON.stringify(trigger) : null}::jsonb,
        ${continuous ? JSON.stringify(Array.from({ length: kind === 'drip' ? 5 : 1 }, () => ({ delayDays: 0, template: 'Hello' }))) : null}::jsonb,
        ${continuous ? iso(NOW + DAY) : null}::timestamptz, ${actors.owner.userId})`);
    const enrollment = continuous ? uuid() : null;
    if (enrollment !== null)
      await tx.execute(sql`INSERT INTO campaign_enrollments
      (id, tenant_id, campaign_id, customer_id, source_key, trigger_type, anchor_at, current_step)
      VALUES (${enrollment}, ${tenant}, ${id}, ${customerId}, 'customer', ${trigger.type},
        ${iso(at)}::timestamptz, ${options.step ?? 1})`);
    await tx.execute(sql`INSERT INTO campaign_recipients
      (id, tenant_id, campaign_id, channel_account_id, customer_id, conversation_id, status,
        enrollment_id, step_no, due_at, queued_at, decided_at, reason_code, message_id, message_sent_at)
      VALUES (${uuid()}, ${tenant}, ${id}, ${acc}, ${customerId}, ${conversation}, ${status},
        ${enrollment}::uuid, ${options.step ?? 1}, ${continuous ? iso(at) : null}::timestamptz,
        ${iso(at)}::timestamptz, ${['sent', 'failed', 'skipped'].includes(status) ? iso(at) : null}::timestamptz,
        ${reasonCode}, ${hasMessage ? uuid() : null}::uuid,
        ${hasMessage ? iso(at) : null}::timestamptz)`);
  });
}

beforeAll(async () => {
  tenant = await createTestTenant();
  foreignTenant = await createTestTenant();
  planless = await createTestTenant();
  await giveCampaignPlan(tenant);
  await giveCampaignPlan(foreignTenant);
  await giveCampaignPlan(planless, false);
  const entries: [Key, SignedIn][] = [];
  for (const key of [
    'owner',
    'branch',
    'none',
    'revoked',
    'noView',
    'assigned',
    'report',
    'foreign',
    'noPlan',
  ] as const)
    entries.push([key, await signedIn(tenantOf(key), `Eligibility ${key}`)]);
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  A = uuid();
  B = uuid();
  treatment = uuid();
  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values([
      { id: A, tenantId: tenant, name: 'A' },
      { id: B, tenantId: tenant, name: 'B' },
    ]);
    const system = await seedSystemRoles(tx, tenant);
    const role = async (
      name: string,
      grants: [shared.Permission, 'all' | 'branch' | 'assigned'][],
    ) => {
      const id = uuid();
      await tx.insert(roles).values({ id, tenantId: tenant, name });
      for (const [permissionKey, scope] of grants)
        await tx
          .insert(rolePermissions)
          .values({ tenantId: tenant, roleId: id, permissionKey, scope });
      return id;
    };
    revokedRole = await role('Eligibility revocable', [['campaign.create', 'branch']]);
    const branchRole = await role('Eligibility branch', [
      ['campaign.create', 'branch'],
      ['customer.view', 'branch'],
    ]);
    const noView = await role('Eligibility aggregate', [['campaign.create', 'all']]);
    const assigned = await role('Eligibility assigned', [
      ['campaign.create', 'all'],
      ['customer.view', 'assigned'],
      ['customer.phone.full', 'all'],
    ]);
    const report = await role('Eligibility report', [['report.view', 'all']]);
    for (const [key, roleId, branchId] of [
      ['owner', system.owner, null],
      ['branch', branchRole, A],
      ['revoked', revokedRole, A],
      ['noView', noView, null],
      ['assigned', assigned, null],
      ['report', report, null],
    ] as const)
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: tenant, userId: actors[key].userId, roleId, branchId });
    await tx.execute(
      sql`INSERT INTO services (id, tenant_id, name, duration_minutes) VALUES (${treatment}, ${tenant}, 'Eligibility treatment', 60)`,
    );
    await tx.execute(
      sql`INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES (${tenant}, ${A}, ${treatment}), (${tenant}, ${B}, ${treatment})`,
    );
  });
  for (const [t, key] of [
    [foreignTenant, 'foreign'],
    [planless, 'noPlan'],
  ] as const)
    await withTenant(t, async (tx) => {
      const system = await seedSystemRoles(tx, t);
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: t, userId: actors[key].userId, roleId: system.owner, branchId: null });
    });
  foreignBranch = uuid();
  planlessBranch = uuid();
  await withTenant(foreignTenant, (tx) =>
    tx.insert(branches).values({ id: foreignBranch, tenantId: foreignTenant, name: 'Foreign' }),
  );
  await withTenant(planless, (tx) =>
    tx.insert(branches).values({ id: planlessBranch, tenantId: planless, name: 'Planless' }),
  );
  accountA = await account(A);
  accountB = await account(B);
  removedAccount = await account(A, tenant, true);
  foreignAccount = await account(foreignBranch, foreignTenant);
  planlessAccount = await account(planlessBranch, planless);
  app = await createApp(
    config,
    createLogger('debug', {
      write: (line) => {
        logs.push(String(line));
      },
    }),
    [],
  );
}, 60_000);
afterAll(async () => {
  await app?.close();
  await closeDatabase();
});

describe('continuous eligibility: current permissions and independent scopes', () => {
  it('registers the preview service as a provider before any HTTP route exists', () => {
    expect(service().preview).toBeTypeOf('function');
  });
  it('enforces the four service/repository scope cases and the current plan', async () => {
    const w = await world();
    const id = await customer(w);
    await appointment(w, id);
    for (const key of ['owner', 'branch'] as const)
      expect((await preview(key, body(w.segment))).total).toBe(1);
    // S15-08c (A13): the audience is the caller's customer.view; none without it.
    expect((await preview('noView', body(w.segment))).total).toBe(0);
    await rejects('none', body(w.segment), 403, 'PERMISSION_DENIED');
    await rejects('report', body(w.segment), 403, 'PERMISSION_DENIED');
    await rejects(
      'branch',
      { ...body(w.segment), branchId: B, channelAccountId: accountB },
      404,
      'NOT_FOUND',
    );
    await rejects('foreign', body(w.segment), 404, 'NOT_FOUND');
    await rejects(
      'owner',
      { ...body(), branchId: foreignBranch, channelAccountId: foreignAccount },
      404,
      'NOT_FOUND',
    );
    await rejects(
      'noPlan',
      { ...body(), branchId: planlessBranch, channelAccountId: planlessAccount },
      403,
      'CAMPAIGN_DISABLED',
    );
  });
  it('rechecks a grant revoked after the session and a successful preview', async () => {
    const w = await world();
    expect((await preview('revoked', body(w.segment))).total).toBe(0);
    await withTenant(tenant, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions WHERE role_id = ${revokedRole}::uuid`),
    );
    await rejects('revoked', body(w.segment), 403, 'PERMISSION_DENIED');
  });
  it('requires an active account at the requested visible branch and a visible segment', async () => {
    const w = await world();
    const spa = await segment(w.filter, null);
    const other = await segment(w.filter, B);
    const foreign = await segment(w.filter, foreignBranch, foreignTenant);
    expect((await preview('owner', body(spa))).total).toBe(0);
    await rejects('branch', body(spa), 404, 'NOT_FOUND');
    for (const segmentId of [other, foreign, uuid()])
      await rejects('owner', body(segmentId), 404, 'NOT_FOUND');
    await rejects('owner', { ...body(w.segment), branchId: B }, 404, 'NOT_FOUND');
    await rejects(
      'owner',
      { ...body(w.segment), channelAccountId: removedAccount },
      404,
      'NOT_FOUND',
    );
    await rejects('owner', { ...body(w.segment), branchId: uuid() }, 404, 'NOT_FOUND');
  });
  it('rejects a visible archived segment with the campaign segment-unavailable error', async () => {
    const w = await world();
    await withTenant(tenant, (tx) =>
      tx.execute(sql`UPDATE segments
      SET status = 'archived', archived_at = now() WHERE id = ${w.segment}::uuid`),
    );
    for (const raw of [body(w.segment), entry(w.segment)])
      await rejects('owner', raw, 422, 'CAMPAIGN_SEGMENT_UNAVAILABLE');
    await rejects('foreign', body(w.segment), 404, 'NOT_FOUND');
  });
  it('uses the account relationship for counts and M6 branch membership for sample scope', async () => {
    const w = await world();
    // S15-06b, ADR 0003 M6: an appointment at B, but the 1-1 thread on
    // accountA (listed for A) makes the customer a member of A: the A-scoped viewer samples it.
    const id = await customer(w);
    await appointment(w, id, { branch: B });
    const p = await preview('branch', body(w.segment));
    expect(p).toMatchObject({ total: 1, afterExclusions: 1 });
    expect(sampleIds(p)).toEqual([id]);
    expect(sampleIds(await preview('owner', body(w.segment)))).toEqual([id]);
    expect((await preview('noView', body(w.segment))).sample).toBeNull();
  });
  it('SQL-intersects assigned sample scope before limiting and always masks phone-like names', async () => {
    const w = await world();
    const mine = await customer(w, { name: 'Call 0901234123', phone: '+84901234123' });
    for (let i = 0; i < 25; i++) await customer(w);
    await withTenant(tenant, (tx) =>
      tx.execute(sql`INSERT INTO customer_assignees
      (tenant_id, customer_id, user_id, kind) VALUES (${tenant}, ${mine}, ${actors.assigned.userId}, 'sale')`),
    );
    // S15-08c (A13): the assigned viewer's audience is its assigned customers, counts included.
    const p = await preview('assigned', entry(w.segment));
    expect(p).toMatchObject({ total: 1, afterExclusions: 1 });
    expect(p.sample).toEqual([
      { id: mine, name: 'Call 09xx xxx 123', greetingName: 'Quý khách', phone: '09xx xxx 123' },
    ]);
    const owner = await preview('owner', entry(w.segment));
    expect([owner.total, owner.sample?.length]).toEqual([26, 20]);
    const noView = await preview('noView', entry(w.segment));
    expect([noView.total, noView.sample]).toEqual([0, null]);
    const isolated = await world();
    const display = await customer(isolated, {
      name: null,
      displayName: 'Call 0901234123',
      phone: '+84901234123',
    });
    expect((await preview('owner', entry(isolated.segment))).sample).toEqual([
      { id: display, name: 'Call 09xx xxx 123', greetingName: 'Quý khách', phone: '09xx xxx 123' },
    ]);
  });
});

// S15-08c (ADR 0003 M11, A13): counts over the selected Zalo set, audience = creator's customer.view.
const onSet = (segmentId: string, ids: string[]) => {
  const raw: Record<string, unknown> = { ...entry(segmentId), channelAccountIds: ids };
  delete raw['channelAccountId'];
  return raw;
};
async function foreignCustomerWithThread(w: World) {
  const id = uuid();
  await withTenant(foreignTenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, created_at,
      full_name, tier) VALUES (${id}, ${foreignTenant}, 'manual',
      ${w.at}::timestamptz, 'Foreign customer', 'new')`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
      customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${uuid()}, ${foreignTenant}, ${foreignBranch}, ${foreignAccount}, ${id}, 'user',
        ${`eligibility-foreign-${id}`}, 'done', now(), now())`);
  });
  return id;
}
/** campaign.create all (spa-wide) plus customer.view `branch` at A only. */
async function branchViewer() {
  const viewer = await signedIn(tenant, 'Eligibility branch viewer');
  await withTenant(tenant, async (tx) => {
    const creator = uuid();
    const view = uuid();
    await tx.insert(roles).values([
      { id: creator, tenantId: tenant, name: `Audience creator ${creator}` },
      { id: view, tenantId: tenant, name: `Audience view ${view}` },
    ]);
    await tx.insert(rolePermissions).values([
      { tenantId: tenant, roleId: creator, permissionKey: 'campaign.create', scope: 'all' },
      { tenantId: tenant, roleId: view, permissionKey: 'customer.view', scope: 'branch' },
    ]);
    await tx.insert(userBranchRoles).values([
      { tenantId: tenant, userId: viewer.userId, roleId: creator, branchId: null },
      { tenantId: tenant, userId: viewer.userId, roleId: view, branchId: A },
    ]);
  });
  return viewer.userId;
}
async function previewAs(userId: string, raw: unknown): Promise<Preview> {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
  try {
    return await service().preview({ tenantId: tenant, userId }, raw);
  } finally {
    clock.mockRestore();
  }
}

describe('S15-08c: audience over the selected Zalo set', () => {
  it('counts a customer once over the set, never an unselected account, a group thread or another tenant', async () => {
    const w = await world();
    const x = await customer(w);
    await thread(x, { account: accountB });
    const accountC = await account(A);
    await customer(w, { account: accountC });
    const groupOnly = await customer(w, { thread: false });
    await thread(groupOnly, { type: 'group' });
    await foreignCustomerWithThread(w);
    for (const raw of [onSet(w.segment, [accountA, accountB]), onSet(w.segment, [accountB])]) {
      const p = await preview('owner', raw);
      expect([p.total, p.afterExclusions]).toEqual([1, 1]);
      expect(sampleIds(p)).toEqual([x]);
    }
    const all = await withTenant(tenant, async (tx) => {
      const audience = campaignAudienceWhere(
        await effectiveOf(tx, actors.owner.userId),
        actors.owner.userId,
      );
      return {
        count: await countRecipientCandidates(tx, w.filter, [accountA, accountB], audience),
        ids: await eligibilityRepo.candidateCustomerIdsOn(
          tx,
          w.filter,
          [accountA, accountB],
          audience,
        ),
        none: await countRecipientCandidates(tx, w.filter, [], audience),
      };
    });
    expect(all).toEqual({ count: 1, ids: [x], none: 0 });
  });
  it('limits the audience to the creator customer.view scope by M6 membership', async () => {
    const w = await world();
    const viewer = await branchViewer();
    const member = await customer(w);
    // Thread only on accountB (listed for B) and an appointment at B: not a member of A.
    const outside = await customer(w, { account: accountB });
    await appointment(w, outside, { branch: B });
    const raw = onSet(w.segment, [accountA, accountB]);
    const narrowed = await previewAs(viewer, raw);
    expect([narrowed.total, sampleIds(narrowed)]).toEqual([1, [member]]);
    const owner = await preview('owner', raw);
    expect([owner.total, sampleIds(owner)]).toEqual([2, [member, outside].sort()]);
    const counts = await withTenant(tenant, async (tx) => ({
      viewer: await countRecipientCandidates(
        tx,
        w.filter,
        [accountA, accountB],
        await creatorAudienceWhere(tx, viewer),
      ),
      owner: await countRecipientCandidates(
        tx,
        w.filter,
        [accountA, accountB],
        await creatorAudienceWhere(tx, actors.owner.userId),
      ),
      noView: await countRecipientCandidates(
        tx,
        w.filter,
        [accountA],
        await creatorAudienceWhere(tx, actors.noView.userId),
      ),
      unknown: await countRecipientCandidates(
        tx,
        w.filter,
        [accountA],
        await creatorAudienceWhere(tx, uuid()),
      ),
      deleted: await countRecipientCandidates(
        tx,
        w.filter,
        [accountA],
        await creatorAudienceWhere(tx, null),
      ),
    }));
    expect(counts).toEqual({ viewer: 1, owner: 2, noView: 0, unknown: 0, deleted: 0 });
  });
  it('requires every account of the set selectable and exactly one account form', async () => {
    const w = await world();
    await rejects(
      'owner',
      { ...body(w.segment), channelAccountIds: [accountA] },
      400,
      'BAD_REQUEST',
    );
    await rejects('owner', onSet(w.segment, [accountA, removedAccount]), 404, 'NOT_FOUND');
    await rejects('owner', onSet(w.segment, [accountA, foreignAccount]), 404, 'NOT_FOUND');
    // The A-scoped creator cannot select accountB (listed for B only).
    await rejects('branch', onSet(w.segment, [accountA, accountB]), 404, 'NOT_FOUND');
    expect((await preview('branch', onSet(w.segment, [accountA]))).total).toBe(0);
  });
});

describe('continuous eligibility: source groups and Q-61 history', () => {
  it.each([undefined, 30, 365].flatMap((days) => [-1, 0, 1].map((delta) => ({ days, delta }))))(
    'uses completion history at inactiveDays=$days, boundary delta=$delta ms',
    async ({ days, delta }) => {
      const w = await world();
      const id = await customer(w);
      await appointment(w, id, { completedAt: NOW - (days ?? 60) * DAY + delta });
      const p = await preview('owner', {
        ...body(w.segment),
        trigger: { type: 'reactivation', ...(days === undefined ? {} : { inactiveDays: days }) },
      });
      expect([p.total, p.afterExclusions]).toEqual([delta <= 0 ? 1 : 0, delta <= 0 ? 1 : 0]);
    },
  );
  it('excludes never-completed customers and honors the latest completion at another branch', async () => {
    const w = await world();
    await customer(w);
    const recent = await customer(w);
    await appointment(w, recent);
    await appointment(w, recent, { branch: B, completedAt: NOW - 59 * DAY });
    const p = await preview('owner', body(w.segment));
    expect([p.total, p.afterExclusions]).toEqual([0, 0]);
    expect(p.exclusions.every(({ count }) => count === 0)).toBe(true);
  });
  it.each(
    ['pending', 'confirmed'].flatMap((status) => [-1, 0, 1].map((delta) => ({ status, delta }))),
  )('blocks $status only when startsAt >= now (delta=$delta ms)', async ({ status, delta }) => {
    const w = await world();
    const id = await customer(w);
    await appointment(w, id);
    await appointment(w, id, { status, startsAt: NOW + delta, completedAt: null });
    expect((await preview('owner', body(w.segment))).total).toBe(delta < 0 ? 1 : 0);
  });
  it.each(
    ['proposed', 'checked_in', 'in_progress'].flatMap((status) =>
      [-DAY, DAY].map((delta) => ({ status, delta })),
    ),
  )(
    'blocks $status with original start delta=$delta regardless of the proposed start',
    async ({ status, delta }) => {
      const w = await world();
      const id = await customer(w);
      await appointment(w, id);
      await appointment(w, id, { branch: B, status, startsAt: NOW + delta, completedAt: null });
      expect((await preview('owner', body(w.segment))).total).toBe(0);
    },
  );
  it('uses only currently completed appointments and their latest completed history timestamp', async () => {
    const w = await world();
    const eligible = await customer(w);
    await appointment(w, eligible);
    await appointment(w, eligible, { status: 'cancelled', completedAt: NOW - DAY });
    const missing = await customer(w);
    await appointment(w, missing, { completedAt: null });
    const latest = await customer(w);
    await appointment(w, latest, { history: [NOW - 90 * DAY, NOW - DAY] });
    const duplicate = await customer(w);
    await appointment(w, duplicate, { history: [NOW - 90 * DAY, NOW - 90 * DAY] });
    await thread(duplicate);
    const p = await preview('owner', body(w.segment));
    expect([p.total, p.afterExclusions]).toEqual([2, 2]);
    expect(sampleIds(p)).toEqual([eligible, duplicate].sort());
  });
  it('reads every merged-away profile once for history and active appointment blockers', async () => {
    const w = await world();
    const recent = await customer(w);
    await appointment(w, recent);
    const recentOld = await customer(w, { merged: recent });
    await appointment(w, recentOld, { branch: B, completedAt: NOW - DAY });
    const blocked = await customer(w);
    await appointment(w, blocked);
    const blockedOld = await customer(w, { merged: blocked });
    await appointment(w, blockedOld, {
      branch: B,
      status: 'proposed',
      startsAt: NOW - DAY,
      completedAt: null,
    });
    const eligible = await customer(w);
    const eligibleOld = await customer(w, { merged: eligible });
    await appointment(w, eligibleOld, { branch: B });
    await thread(eligible);
    const p = await preview('owner', body(w.segment));
    expect([p.total, p.afterExclusions]).toEqual([1, 1]);
    expect(sampleIds(p)).toEqual([eligible]);
  });
  it('terminates lineage reads at a merge cycle without duplicating facts', async () => {
    const w = await world();
    const left = uuid();
    const right = uuid();
    // Deliberately malformed legacy lineage: INSERT does not run the merge UPDATE guard.
    await withTenant(tenant, (tx) =>
      tx.execute(sql`INSERT INTO customers
      (id, tenant_id, source, created_at, merged_into_id, merged_at)
      VALUES (${left}, ${tenant}, 'manual', ${w.at}::timestamptz, ${right}, now()),
        (${right}, ${tenant}, 'manual', ${w.at}::timestamptz, ${left}, now())`),
    );
    await thread(right);
    await appointment(w, right);
    await priorRecipient(w, left);
    await optOut(right);
    await withTenant(tenant, async (tx) => {
      const appointments = await eligibilityRepo.reactivationAppointments(tx, [left]);
      expect(appointments.get(left)).toEqual([
        {
          status: 'completed',
          startsAt: NOW - 400 * DAY,
          completedAt: NOW - 90 * DAY,
        },
      ]);
      const facts = await eligibilityRepo.safetyFacts(tx, [left], [accountA], NOW);
      expect(facts).toEqual([
        {
          id: left,
          hasThread: true,
          optedOut: true,
          statuses: ['done'],
          lastContactAt: null,
          queuedAtTimes: [NOW - DAY],
        },
      ]);
    });
  }, 20_000);
  it('requires a user thread on the chosen account and matches the stored segment filter', async () => {
    const w = await world({ tiers: ['vip'] });
    const eligible = await customer(w, { tier: 'vip', source: 'import' });
    await thread(eligible);
    await customer(w, { tier: 'vip', merged: eligible });
    await customer(w, { tier: 'vip', thread: false });
    await customer(w, { tier: 'vip', account: accountB });
    const groupOnly = await customer(w, { tier: 'vip', thread: false });
    await thread(groupOnly, { type: 'group' });
    await customer(w, { tier: 'new' });
    const p = await preview('owner', entry(w.segment));
    expect([p.total, p.afterExclusions, bucket(p, 'no_thread')]).toEqual([1, 1, 0]);
    expect(sampleIds(p)).toEqual([eligible]);
  });
  it('allows reactivation without a segment while keeping the account boundary', async () => {
    const w = await world();
    const isolated = await account(A);
    const id = await customer(w, { account: isolated });
    await appointment(w, id);
    for (const extra of [{}, { segmentId: null }]) {
      const p = await preview('owner', { ...body(), channelAccountId: isolated, ...extra });
      expect([p.total, p.afterExclusions]).toEqual([1, 1]);
      expect(sampleIds(p)).toEqual([id]);
    }
  });
});

describe('continuous eligibility: disjoint safety exclusions', () => {
  it('counts the first opt-out/open/contact/frequency reason across tenant accounts and lineage', async () => {
    const w = await world();
    const opted = await customer(w);
    const optedOld = await customer(w, { merged: opted, account: accountB });
    await optOut(optedOld);
    await thread(optedOld, { account: accountB, status: 'open', inboundAt: NOW - HOUR });
    const open = await customer(w);
    const openOld = await customer(w, { merged: open, account: accountB });
    await thread(openOld, { account: accountB, status: 'open', contactAt: NOW - HOUR });
    const contact = await customer(w);
    const contactOld = await customer(w, { merged: contact, account: accountB });
    await thread(contactOld, { account: accountB, contactAt: NOW - HOUR, origin: 'other_device' });
    const capped = await customer(w);
    const safe = await customer(w);
    for (const id of [opted, open, contact, capped]) {
      await priorRecipient(w, id, { kind: 'event', status: 'sent' });
      await priorRecipient(w, id, { kind: 'drip', step: 3 });
    }
    for (const id of [opted, open, contact, capped, safe]) await appointment(w, id);
    for (const raw of [body(w.segment), entry(w.segment)]) {
      const p = await preview('owner', raw);
      expect(p).toMatchObject({
        total: 5,
        afterExclusions: 1,
        exclusions: [
          { reason: 'no_thread', count: 0 },
          { reason: 'opted_out', count: 1 },
          { reason: 'open_conversation', count: 1 },
          { reason: 'recent_contact', count: 1 },
          { reason: 'frequency_cap', count: 1 },
        ],
      });
      expect(sampleIds(p)).toEqual([safe]);
    }
  });
  it.each([-1, 0, 1])(
    'applies the inclusive tenant-wide seven-day boundary at delta=%s ms',
    async (delta) => {
      const w = await world();
      const id = await customer(w);
      const old = await customer(w, { merged: id, account: accountB });
      await appointment(w, id);
      await priorRecipient(w, id, { kind: 'broadcast', status: 'sent', at: NOW - DAY });
      await priorRecipient(w, old, { kind: 'reactivation', at: NOW - 7 * DAY + delta });
      for (const raw of [body(w.segment), entry(w.segment)]) {
        const p = await preview('owner', raw);
        expect([p.total, p.afterExclusions, bucket(p, 'frequency_cap')]).toEqual([
          1,
          delta < 0 ? 1 : 0,
          delta < 0 ? 0 : 1,
        ]);
      }
    },
  );
  it.each([-1, 0, 1])(
    'applies inclusive 24-hour inbound and staff contact at delta=%s ms',
    async (delta) => {
      const w = await world();
      const inbound = await customer(w);
      await thread(inbound, { account: accountB, inboundAt: NOW - DAY + delta });
      const staff = await customer(w);
      await thread(staff, { account: accountB, contactAt: NOW - DAY + delta });
      const p = await preview('owner', entry(w.segment));
      expect([p.total, p.afterExclusions, bucket(p, 'recent_contact')]).toEqual([
        2,
        delta < 0 ? 2 : 0,
        delta < 0 ? 0 : 2,
      ]);
    },
  );
  it('honors tightened settings and sender frequency semantics for failed and skipped attempts', async () => {
    const w = await world();
    const queued = await customer(w);
    const failed = await customer(w);
    const expired = await customer(w);
    const safe = await customer(w);
    await priorRecipient(w, queued, { kind: 'drip', step: 5 });
    await priorRecipient(w, failed, {
      kind: 'event',
      status: 'failed',
      reasonCode: 'unknown',
      message: true,
    });
    await priorRecipient(w, expired, {
      kind: 'reactivation',
      status: 'skipped',
      reasonCode: 'send_expired',
      message: true,
    });
    await priorRecipient(w, safe, { status: 'pending' });
    await priorRecipient(w, safe, { status: 'skipped', reasonCode: 'opted_out' });
    await priorRecipient(w, safe, { status: 'skipped', reasonCode: 'send_expired' });
    for (const reasonCode of [
      'not_connected',
      'temporary',
      'rate_limited',
      'invalid_command',
      'quote_unsupported',
    ]) {
      await priorRecipient(w, safe, { status: 'failed', reasonCode, message: true });
    }
    for (const id of [queued, failed, expired, safe]) await appointment(w, id);
    await asOwnerTenant(tenant, (client) =>
      client.query(
        `UPDATE tenants SET settings =
      jsonb_set(settings, '{campaign}', '{"maxPerCustomer7d":1}'::jsonb) WHERE id = $1`,
        [tenant],
      ),
    );
    try {
      for (const raw of [body(w.segment), entry(w.segment)]) {
        const p = await preview('owner', raw);
        expect([p.total, p.afterExclusions, bucket(p, 'frequency_cap')]).toEqual([4, 1, 3]);
        expect(sampleIds(p)).toEqual([safe]);
      }
    } finally {
      await asOwnerTenant(tenant, (client) =>
        client.query(`UPDATE tenants SET settings = settings - 'campaign' WHERE id = $1`, [tenant]),
      );
    }
  });
  it('keeps window and account quota deferrals eligible in both preview modes', async () => {
    const w = await world();
    const id = await customer(w);
    await appointment(w, id);
    for (let i = 0; i < 3; i++)
      await priorRecipient(w, await customer(w), { at: NOW - HOUR / 2, account: accountA });
    for (const raw of [body(w.segment), entry(w.segment)]) {
      for (const now of [NOW, NOW + 11 * HOUR]) {
        const p = await preview('owner', raw, now);
        expect(p.total).toBe(raw.kind === 'reactivation' ? 1 : 4);
        expect(p.afterExclusions).toBe(p.total);
        expect(p.exclusions.every(({ count }) => count === 0)).toBe(true);
      }
    }
  });
});

describe('continuous eligibility: strict body semantics and read-only behavior', () => {
  it('rejects bodies without an object and the required branch/account identity', async () => {
    service();
    for (const raw of [undefined, null, [], 'reactivation', 1]) {
      await rejects('owner', raw, 400, 'BAD_REQUEST');
    }
    const w = await world();
    for (const key of ['branchId', 'channelAccountId']) {
      await rejects('owner', { ...body(w.segment), [key]: undefined }, 400, 'BAD_REQUEST');
    }
  });
  it.each([
    { kind: 'event', trigger: { type: 'birthday' } },
    { kind: 'drip', trigger: { type: 'birthday' } },
    { kind: 'drip', trigger: { type: 'new_customer', delayMinutes: 60 } },
    {
      kind: 'drip',
      trigger: { type: 'appointment_completed', serviceIds: null, delayMinutes: 60 },
    },
    { kind: 'reactivation', trigger: { type: 'segment_entry' } },
    { kind: 'broadcast', trigger: { type: 'reactivation' } },
    { kind: 'unknown', trigger: { type: 'unknown' } },
  ])(
    'rejects unsupported endpoint trigger $kind/$trigger.type with TRIGGER_INVALID',
    async (override) => {
      const w = await world();
      await rejects('owner', { ...body(w.segment), ...override }, 400, 'TRIGGER_INVALID');
    },
  );
  it.each([29, 366, 60.5, '60', null])(
    'uses the builder semantic code for inactiveDays=%s',
    async (inactiveDays) => {
      const w = await world();
      const trigger = { type: 'reactivation', inactiveDays };
      expect(
        shared.validateCampaignContinuousConfig(
          {
            kind: 'reactivation',
            trigger,
            steps: [{ delayDays: 0, template: 'Hello' }],
            endsAt: iso(NOW + DAY),
          },
          { activationAt: NOW, startsAt: NOW },
        ),
      ).toEqual({ ok: false, code: 'TRIGGER_INVALID' });
      await rejects('owner', { ...body(w.segment), trigger }, 400, 'TRIGGER_INVALID');
    },
  );
  it('maps missing/malformed triggers and required segment identities to TRIGGER_INVALID', async () => {
    const w = await world();
    for (const trigger of [undefined, null, {}, { type: 'unknown' }])
      await rejects('owner', { ...body(w.segment), trigger }, 400, 'TRIGGER_INVALID');
    for (const segmentId of [undefined, null, 'not-a-uuid'])
      await rejects('owner', { ...entry(w.segment), segmentId }, 400, 'TRIGGER_INVALID');
    for (const key of ['branchId', 'channelAccountId'])
      await rejects('owner', { ...body(w.segment), [key]: 'not-a-uuid' }, 400, 'BAD_REQUEST');
  });
  it.each([
    'filter',
    'phone',
    'zaloIds',
    'customerIds',
    'recipients',
    'importId',
    'source',
    'sourceKey',
    'birthDate',
    'activate',
    'activationAt',
    'steps',
    'extra',
  ])(
    'rejects selector/activation key %s at root and inside either preview trigger',
    async (key) => {
      const w = await world();
      for (const raw of [body(w.segment), entry(w.segment)]) {
        await rejects('owner', { ...raw, [key]: [uuid()] }, 400, 'BAD_REQUEST');
        await rejects(
          'owner',
          { ...raw, trigger: { ...raw.trigger, [key]: [uuid()] } },
          400,
          'BAD_REQUEST',
        );
      }
      await rejects(
        'owner',
        { ...body(w.segment), trigger: { type: 'reactivation', inactiveDays: 29, [key]: true } },
        400,
        'BAD_REQUEST',
      );
    },
  );
  it('creates no enrollments, recipients, sources, baselines, jobs or audit and emits only masked sample fields', async () => {
    const w = await world();
    const id = await customer(w, { name: 'Call 0901234123', phone: '+84901234123' });
    await appointment(w, id);
    await priorRecipient(w, id);
    const tables = [
      'campaigns',
      'campaign_enrollments',
      'campaign_recipients',
      'campaign_status_history',
      'segments',
      'customers',
      'conversations',
      'appointments',
      'appointment_status_history',
      'messages',
      'opt_outs',
      'outbox_events',
      'audit_logs',
    ];
    const snapshot = (t: string) =>
      withTenant(t, async (tx) => {
        const result: { table: string; n: number; digest: string }[] = [];
        for (const table of tables) {
          const row = (
            await tx.execute<{ n: number; digest: string }>(sql`SELECT count(*)::int AS n,
          md5(coalesce(string_agg(to_jsonb(r)::text, '' ORDER BY to_jsonb(r)::text), '')) AS digest FROM ${sql.raw(table)} r`)
          ).rows[0]!;
          result.push({ table, ...row });
        }
        return result;
      });
    const before = await snapshot(tenant);
    const beforeForeign = await snapshot(foreignTenant);
    const enabled = [...shared.ENABLED_CONTINUOUS_TRIGGERS];
    const logStart = logs.length;
    for (const raw of [body(w.segment), entry(w.segment)]) {
      const p = await preview('owner', raw);
      expect(p.sample).toEqual([
        { id, name: 'Call 09xx xxx 123', greetingName: 'Quý khách', phone: '09xx xxx 123' },
      ]);
      expect(Object.keys(p).sort()).toEqual(['afterExclusions', 'exclusions', 'sample', 'total']);
      expect(JSON.stringify(p)).not.toMatch(/0901234123|84901234123|1991-02-03/);
    }
    await rejects('owner', { ...body(w.segment), sourceKey: 'customer' }, 400, 'BAD_REQUEST');
    await rejects('none', body(w.segment), 403, 'PERMISSION_DENIED');
    await rejects('foreign', body(w.segment), 404, 'NOT_FOUND');
    expect(await snapshot(tenant)).toEqual(before);
    expect(await snapshot(foreignTenant)).toEqual(beforeForeign);
    expect(logs.slice(logStart).join('')).not.toMatch(
      /0901234123|84901234123|1991-02-03|Contact fixture/,
    );
    expect(shared.ENABLED_CONTINUOUS_TRIGGERS).toEqual(enabled);
  });
});

type Statement = { text: string; params: unknown[] };
async function observe(raw: unknown) {
  const statements: Statement[] = [];
  const original = PgDialect.prototype.sqlToQuery;
  // Capture bound SQL for EXPLAIN; countStatements observes the actual driver calls in test support.
  const probe = vi.spyOn(PgDialect.prototype, 'sqlToQuery').mockImplementation(function (
    this: PgDialect,
    ...args: Parameters<PgDialect['sqlToQuery']>
  ) {
    const query = original.apply(this, args);
    statements.push({ text: query.sql, params: query.params });
    return query;
  });
  try {
    let result: Preview | undefined;
    const statementCount = await countStatements(/./, async () => {
      result = await preview('owner', raw);
    });
    return { result: result!, statements, statementCount };
  } finally {
    probe.mockRestore();
  }
}
async function bulk(w: World, n: number) {
  await withTenant(tenant, async (tx) => {
    // Test seeding only: the app's 15s statement_timeout would cancel the 20000-row generate_series inserts.
    await tx.execute(sql`SET LOCAL statement_timeout = 0`);
    await tx.execute(sql`WITH inserted AS (INSERT INTO customers
      (id, tenant_id, source, created_at, full_name)
      SELECT gen_random_uuid(), ${tenant}::uuid, 'manual', ${w.at}::timestamptz, 'Bulk customer'
      FROM generate_series(1, ${n}) RETURNING id)
      INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id, thread_type,
        thread_id, status, status_at, last_message_at)
      SELECT gen_random_uuid(), ${tenant}::uuid, ${A}::uuid, ${accountA}::uuid, id, 'user', id::text, 'done', now(), now() FROM inserted`);
    await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
      SELECT gen_random_uuid(), ${tenant}::uuid, id, ${A}::uuid, ${treatment}::uuid, ${w.performer}::uuid,
        ${iso(NOW - 90 * DAY - HOUR)}::timestamptz, ${iso(NOW - 90 * DAY)}::timestamptz,
        ${iso(NOW - 90 * DAY)}::timestamptz, 'completed', 'staff', ${actors.owner.userId}::uuid
      FROM customers WHERE created_at = ${w.at}::timestamptz`);
    // Production-like sizes for opt_outs/campaign_recipients so the planner picks the (tenant_id, customer_id) index lookups.
    await tx.execute(sql`INSERT INTO opt_outs (tenant_id, customer_id, status, source, changed_by, changed_at)
      SELECT ${tenant}::uuid, c.id, 'opted_in', 'staff', ${actors.owner.userId}::uuid, now()
      FROM customers c WHERE c.tenant_id = ${tenant}::uuid AND c.created_at = ${w.at}::timestamptz
      ON CONFLICT (tenant_id, customer_id) DO NOTHING`);
    const priorCampaign = uuid();
    await tx.execute(sql`INSERT INTO campaigns
      (id, tenant_id, branch_id, channel_account_id, kind, name, segment_id, template, trigger, steps, ends_at, created_by)
      VALUES (${priorCampaign}, ${tenant}, ${A}, ${accountA}, 'broadcast', 'Bulk prior', ${w.segment},
        'Hello', null, null, null, ${actors.owner.userId})`);
    await tx.execute(sql`INSERT INTO campaign_recipients
      (id, tenant_id, campaign_id, channel_account_id, customer_id, conversation_id, status, queued_at)
      SELECT gen_random_uuid(), ${tenant}::uuid, ${priorCampaign}::uuid, ${accountA}::uuid, c.id, cv.id, 'queued',
        now() - interval '30 days'
      FROM customers c
      JOIN conversations cv ON cv.tenant_id = c.tenant_id AND cv.customer_id = c.id AND cv.thread_type = 'user'
      WHERE c.tenant_id = ${tenant}::uuid AND c.created_at = ${w.at}::timestamptz`);
  });
  await asOwnerTenant(tenant, (client) =>
    client.query(
      `INSERT INTO appointment_status_history
    (id, tenant_id, appointment_id, from_status, to_status, actor_kind, created_at)
    SELECT gen_random_uuid(), a.tenant_id, a.id, 'in_progress', 'completed', 'system', $2::timestamptz
    FROM appointments a JOIN customers c ON c.tenant_id = a.tenant_id AND c.id = a.customer_id
    WHERE c.created_at = $1::timestamptz`,
      [w.at, iso(NOW - 90 * DAY)],
    ),
  );
  // Fresh bulk rows have no planner statistics yet (autovacuum has not run): refresh them, as production tables have.
  // The fixture also loads opt_outs/campaign_recipients rows so the planner uses index lookups as in production.
  await asOwnerTenant(tenant, async (client) => {
    await client.query(
      'ANALYZE customers, conversations, appointments, appointment_status_history, opt_outs, campaign_recipients',
    );
  });
}
type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Loops': number;
  Plans?: PlanNode[];
};
type Plan = { Plan: PlanNode; 'Execution Time': number };
const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];
describe('continuous eligibility: bounded bulk reads', () => {
  it('returns reconciled zeros without contact, opt-out, frequency or appointment facts queries', async () => {
    const w = await world();
    for (const raw of [body(w.segment), entry(w.segment)]) {
      const { result, statements } = await observe(raw);
      expect(result).toEqual({
        total: 0,
        afterExclusions: 0,
        exclusions: REASONS.map((reason) => ({ reason, count: 0 })),
        sample: [],
      });
      expect(
        statements.filter(({ text }) =>
          /\b(opt_outs|campaign_recipients|appointments|appointment_status_history)\b/i.test(text),
        ),
      ).toHaveLength(0);
    }
  });
  it('keeps statement counts bounded for 50 and 20000 customers, with no repeated sequential scans', async () => {
    const small = await world();
    await bulk(small, 50);
    const big = await world();
    await bulk(big, 20_000);
    for (const makeBody of [body, entry]) {
      const baseline = await observe(makeBody(small.segment));
      const large = await observe(makeBody(big.segment));
      expect([baseline.result.total, baseline.result.afterExclusions]).toEqual([50, 50]);
      expect([
        large.result.total,
        large.result.afterExclusions,
        large.result.sample?.length,
      ]).toEqual([20_000, 20_000, 20]);
      expect(large.statementCount).toBe(baseline.statementCount);
      expect(large.statementCount).toBeLessThanOrEqual(25);
      const reads = large.statements.filter(
        ({ text }) =>
          /^\s*(SELECT|WITH)\b/i.test(text) &&
          /\b(customers|appointments|conversations|opt_outs|campaign_recipients)\b/i.test(text),
      );
      expect(reads.length).toBeGreaterThan(0);
      await withTenant(tenant, async (tx) => {
        for (const query of reads) {
          const row = (
            await tx.execute<{ 'QUERY PLAN': Plan[] }>(
              whereFragment({
                sql: `EXPLAIN (ANALYZE, FORMAT JSON) ${query.text}`,
                params: query.params,
              }),
            )
          ).rows[0]!;
          const plan = row['QUERY PLAN'][0]!;
          // Numeric assertions keep bound arrays and customer details out of failure output.
          const offenders = nodes(plan.Plan)
            .filter((node) => node['Node Type'] === 'Seq Scan' && node['Actual Loops'] > 20)
            .map((node) => `${node['Relation Name'] ?? '?'}:${node['Actual Loops']}`);
          expect(offenders).toEqual([]);
          expect(plan['Execution Time']).toBeLessThan(5000);
        }
      });
    }
  }, 60_000);
});

// S18-06b: a v2 segment (include/exclude lists) is parsed with its stored version; the include
// branch keeps the zalo_sync guard and never widens the creator's customer.view audience.
describe('S18-06b: segment filter v2 in the eligibility preview', () => {
  async function v2World() {
    const w = await world();
    const other = await world();
    const a = await customer(w);
    const b = await customer(w);
    const x = await customer(other);
    const z = await customer(w, { source: 'zalo_sync' });
    const id = await segment(
      { ...w.filter, includeCustomerIds: [x, z], excludeCustomerIds: [b] },
      A,
      tenant,
      2,
    );
    return { a, b, x, z, id };
  }
  it('counts conditions plus included ids minus excluded ids, without zalo_sync', async () => {
    const v = await v2World();
    const p = await preview('owner', entry(v.id));
    expect([p.total, p.afterExclusions]).toEqual([2, 2]);
    expect(sampleIds(p)).toEqual([v.a, v.x].sort());
  });
  it('still limits included ids to the creator audience', async () => {
    const v = await v2World();
    await withTenant(tenant, (tx) =>
      tx.execute(sql`INSERT INTO customer_assignees
      (tenant_id, customer_id, user_id, kind) VALUES (${tenant}, ${v.a}, ${actors.assigned.userId}, 'sale')`),
    );
    const p = await preview('assigned', entry(v.id));
    expect([p.total, p.afterExclusions]).toEqual([1, 1]);
    expect(sampleIds(p)).toEqual([v.a]);
  });
});
