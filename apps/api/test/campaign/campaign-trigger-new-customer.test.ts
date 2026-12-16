// S7-08c: customer.created and the durable tick share DB eligibility and lineage deduplication.
import { campaignTickSlot, CUSTOMER_IMPORT_HEADERS, customerDetailSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  enrollNewCustomer,
  newCustomerCandidates,
} from '../../src/modules/campaign/campaign-enroll.repository.js';
import { createCampaignTickHandlers } from '../../src/modules/campaign/campaign-tick.job.js';
import {
  createCustomerCreatedSubscription,
  customerCreatedSubscription,
} from '../../src/modules/campaign/campaign-trigger.consumer.js';
import {
  CUSTOMER_CREATED_EVENT,
  CUSTOMER_EVENT_VERSION,
  customerCreatedEventSchema,
} from '../../src/modules/customer/customer-events.js';
import { CUSTOMER_IMPORT_HANDLERS } from '../../src/modules/customer/import/import.job.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { withTenant, type Tx } from '../../src/platform/db/index.js';
import { WORKER_SUBSCRIPTIONS } from '../../src/platform/queue/worker.module.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { ImportStorage } from '../../src/platform/storage/import-storage.js';
import { buildProfileWorld } from '../customer/customer-profile-fixture.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { linkCustomerToCampaignAccount } from '../support/campaign-e2e-world.js';
import { harness, message } from '../support/core-ingest.js';
import { json } from '../support/session-http.js';
import { buildZip, xlsxParts } from '../xlsx/fixtures.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
let w: Awaited<ReturnType<typeof transitionWorld>>;
let importedWorld: Awaited<ReturnType<typeof buildProfileWorld>> | undefined;
type Target = { tenant: string; branch: string; account: string; actor: string };
const target = (): Target => ({
  tenant: w.tenant,
  branch: w.A,
  account: w.accA,
  actor: w.actors.owner.userId,
});

beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  try {
    // Closing either Nest app closes the shared DB pool, so defer both until every test finishes.
    await importedWorld?.server.app.close();
  } finally {
    await w?.close();
  }
});
beforeEach(async () => {
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
      pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running')`);
  // Each test owns its recent customers; previous tests cannot become new tick candidates.
  await w.exec('UPDATE customers SET created_at = $1::timestamptz', [iso(NOW - 30 * DAY)]);
});

async function campaign(
  options: {
    target?: Target;
    delayMinutes?: number;
    firstDelayDays?: number;
    endsAt?: number;
    kind?: 'event' | 'drip';
    channelAccountIds?: string[];
    history?: { status: string; at: number }[];
  } = {},
) {
  const t = options.target ?? target();
  const id = uuidv7();
  const history = options.history ?? [{ status: 'running', at: NOW - 2 * HOUR }];
  await asOwnerTenant(t.tenant, async (client) => {
    await client.query(
      `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name, status,
         template, trigger, steps, starts_at, ends_at, created_by, filter_snapshot, filter_version,
         rules_snapshot, approved_by, approved_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'running', NULL, $7::jsonb, $8::jsonb,
         $9::timestamptz, $10::timestamptz, $11, '{}'::jsonb, 1, $12::jsonb, $11, $9::timestamptz)`,
      [
        id,
        t.tenant,
        t.branch,
        t.account,
        options.kind ?? 'event',
        `New customer ${id}`,
        JSON.stringify({ type: 'new_customer', delayMinutes: options.delayMinutes ?? 60 }),
        JSON.stringify([
          { delayDays: options.firstDelayDays ?? 0, template: 'Welcome {ten_khach}' },
          ...(options.kind === 'drip' ? [{ delayDays: 1, template: 'Welcome follow up' }] : []),
        ]),
        iso(history[0]!.at),
        iso(options.endsAt ?? NOW + 10 * DAY),
        t.actor,
        JSON.stringify({
          sendWindowStart: '08:00',
          sendWindowEnd: '20:00',
          maxPerCustomer7d: 2,
          autoPauseErrorPct: 10,
        }),
      ],
    );
    await client.query(
      `INSERT INTO campaign_channel_accounts (tenant_id, campaign_id, channel_account_id)
       SELECT $1::uuid, $2::uuid, unnest($3::uuid[]) ON CONFLICT DO NOTHING`,
      [t.tenant, id, options.channelAccountIds ?? [t.account]],
    );
    for (let i = 0; i < history.length; i += 1) {
      const item = history[i]!;
      await client.query(
        `INSERT INTO campaign_status_history (id, tenant_id, campaign_id, from_status, to_status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz)`,
        [
          uuidv7(),
          t.tenant,
          id,
          history[i - 1]?.status ?? 'pending_approval',
          item.status,
          iso(item.at),
        ],
      );
    }
  });
  return id;
}

async function customer(
  options: {
    source?: string;
    accountId?: string | null;
    createdAt?: number;
    provisional?: boolean;
  } = {},
) {
  const id = uuidv7();
  await w.exec(
    `INSERT INTO customers (id, tenant_id, source, full_name, created_at, provisional)
     VALUES ($1, $2, $3, $4, $5::timestamptz, $6)`,
    [
      id,
      w.tenant,
      options.source ?? 'manual',
      `Customer ${id}`,
      iso(options.createdAt ?? NOW - HOUR),
      options.provisional ?? false,
    ],
  );
  if (options.accountId !== null)
    await linkCustomerToCampaignAccount(w.tenant, id, options.accountId ?? w.accA);
  return id;
}
async function customersAt(count: number, createdAt: string) {
  const ids = Array.from({ length: count }, () => uuidv7());
  await w.exec(
    `INSERT INTO customers (id, tenant_id, source, full_name, created_at, provisional)
     SELECT id, $2, 'manual', 'Sweep customer', $3::timestamptz, false
     FROM unnest($1::uuid[]) AS c(id)`,
    [ids, w.tenant, createdAt],
  );
  await linkCustomerToCampaignAccount(w.tenant, ids, w.accA);
  return ids;
}
const deliver = (customerId: string, tenantId = w.tenant) =>
  createCustomerCreatedSubscription().handle({
    eventId: uuidv7(),
    tenantId,
    data: { customerId, source: 'manual' },
  });
const enrollments = (campaignId: string, tenantId = w.tenant) =>
  withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<{
          id: string;
          customer: string;
          trigger: string;
          source: string;
          appointment: string | null;
        }>(sql`SELECT id::text AS id, customer_id::text AS customer, trigger_type AS trigger,
      source_key AS source, appointment_id::text AS appointment FROM campaign_enrollments
    WHERE campaign_id = ${campaignId}::uuid`)
      ).rows,
  );
const recipients = (campaignId: string, tenantId = w.tenant) =>
  withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<{
          customer: string;
          step: number;
          dueAt: number;
          status: string;
          channelAccountId: string;
        }>(sql`SELECT customer_id::text AS customer, step_no AS step, status,
      channel_account_id::text AS "channelAccountId",
      (extract(epoch FROM due_at) * 1000)::float8 AS "dueAt" FROM campaign_recipients
    WHERE campaign_id = ${campaignId}::uuid`)
      ).rows,
  );
const eventsFor = (tenantId: string, customerId: string) =>
  withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<{
          id: string;
          version: number;
          payload: unknown;
        }>(sql`SELECT id::text AS id, payload_version AS version, payload FROM outbox_events
    WHERE event_type = ${CUSTOMER_CREATED_EVENT} AND payload->>'customerId' = ${customerId}`)
      ).rows,
  );
const context = (tenantId: string) => ({
  tenantId,
  jobId: uuidv7(),
  inTenant: <T>(fn: (tx: Tx) => Promise<T>) => withTenant(tenantId, fn),
  delay: async () => {
    throw new Error('UNEXPECTED_DELAY');
  },
  rateLimit: async () => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});
async function runTick(campaignId: string, tenantId = w.tenant, at = Date.now()) {
  const runner = createCampaignTickHandlers({ now: () => at })['campaign.tick']![1] as JobRunner;
  await runner.run({ campaignId, version: 1, slot: campaignTickSlot(at) }, context(tenantId));
}

it('registers the versioned customer.created subscription in the worker', () => {
  expect(customerCreatedSubscription.type).toBe(CUSTOMER_CREATED_EVENT);
  expect(customerCreatedSubscription.version).toBe(CUSTOMER_EVENT_VERSION);
  expect(WORKER_SUBSCRIPTIONS).toContain(customerCreatedSubscription);
});

it('enrolls a POST /customers outbox payload with step one due at creation plus 60 minutes', async () => {
  const c = await campaign();
  const reply = await w.call('owner', 'POST', '/customers', {
    fullName: `Manual ${uuidv7()}`,
  });
  expect(reply.status, reply.text).toBe(201);
  const id = customerDetailSchema.parse(json(reply.text)).id;
  await linkCustomerToCampaignAccount(w.tenant, id, w.accA);
  const [event] = await eventsFor(w.tenant, id);
  expect(event?.version).toBe(CUSTOMER_EVENT_VERSION);
  await customerCreatedSubscription.handle({
    tenantId: w.tenant,
    eventId: event!.id,
    data: customerCreatedEventSchema.parse(event!.payload),
  });
  expect(await enrollments(c)).toMatchObject([
    { customer: id, trigger: 'new_customer', source: 'customer', appointment: null },
  ]);
  const created = await w.rows<{ at: number }>(sql`SELECT
    (extract(epoch FROM created_at) * 1000)::float8 AS at FROM customers WHERE id = ${id}::uuid`);
  const rows = await recipients(c);
  expect(rows).toMatchObject([
    { customer: id, step: 1, status: 'pending', channelAccountId: w.accA },
  ]);
  // PostgreSQL retains microseconds; the enrollment Date/ISO write has millisecond precision.
  expect(rows[0]!.dueAt).toBe(Math.trunc(created[0]!.at) + HOUR);
});

it('leaves a provisional zalo customer created through FakeChannel unenrolled', async () => {
  const h = harness();
  try {
    const f = await h.fixture();
    const t = await withTenant(
      f.tenantId,
      async (tx) =>
        (
          await tx.execute<Target>(sql`
      SELECT current_setting('app.tenant_id') AS tenant, a.branch_id::text AS branch,
        a.id::text AS account, u.id::text AS actor FROM channel_accounts a CROSS JOIN users u
      WHERE a.id = ${f.channelAccountId}::uuid LIMIT 1`)
        ).rows[0]!,
    );
    const c = await campaign({ target: t });
    const outcomes = h.consume(f);
    await f.fake.inject(message(f));
    await h.drained(f, outcomes, 1);
    const customers = await withTenant(
      t.tenant,
      async (tx) =>
        (
          await tx.execute<{ id: string; provisional: boolean }>(
            sql`SELECT id::text AS id, provisional FROM customers WHERE source = 'zalo'`,
          )
        ).rows,
    );
    expect(customers).toHaveLength(1);
    expect(customers[0]!.provisional).toBe(true);
    const id = customers[0]!.id;
    const [event] = await eventsFor(t.tenant, id);
    expect(event?.payload).toEqual({ customerId: id, source: 'zalo' });
    const delivery = {
      tenantId: t.tenant,
      eventId: event!.id,
      data: customerCreatedEventSchema.parse(event!.payload),
    };
    await customerCreatedSubscription.handle(delivery);
    await customerCreatedSubscription.handle(delivery);
    expect(await enrollments(c, t.tenant)).toEqual([]);
    expect(await recipients(c, t.tenant)).toEqual([]);
  } finally {
    await h.stop();
    await h.cleanup();
  }
});

it.each(['event', 'drip'] as const)(
  'deduplicates repeated and concurrent handler/tick deliveries for %s',
  async (kind) => {
    const c = await campaign({ kind });
    const id = await customer({ source: 'zalo' });
    await Promise.all([deliver(id), deliver(id), runTick(c)]);
    await deliver(id);
    await runTick(c);
    expect(await enrollments(c)).toMatchObject([{ customer: id }]);
    expect(await recipients(c)).toHaveLength(1);
  },
);

it('waits for a campaign-account conversation and recovers it on a later tick', async () => {
  const c = await campaign();
  const id = await customer({ accountId: null });
  await deliver(id);
  await runTick(c);
  expect(await withTenant(w.tenant, (tx) => enrollNewCustomer(tx, c, id, NOW))).toBe('gone');
  expect(await enrollments(c)).toEqual([]);
  expect(await recipients(c)).toEqual([]);
  await linkCustomerToCampaignAccount(w.tenant, id, w.accA);
  await runTick(c);
  await deliver(id);
  expect(await enrollments(c)).toMatchObject([{ customer: id }]);
  expect(await recipients(c)).toHaveLength(1);
});

it('rejects a conversation only on an account outside the campaign set', async () => {
  const c = await campaign();
  const id = await customer({ source: 'zalo', accountId: w.accB });
  await deliver(id);
  await runTick(c);
  expect(await withTenant(w.tenant, (tx) => enrollNewCustomer(tx, c, id, NOW))).toBe('gone');
  expect(await enrollments(c)).toEqual([]);
  expect(await recipients(c)).toEqual([]);
});

it('rejects a conversation only on a secondary campaign account from another branch', async () => {
  const c = await campaign({ channelAccountIds: [w.accA, w.accB] });
  const id = await customer({ source: 'zalo', accountId: w.accB });
  await deliver(id);
  expect(await enrollments(c)).toEqual([]);
  expect(await recipients(c)).toEqual([]);
  await deliver(id);
  expect(await withTenant(w.tenant, (tx) => enrollNewCustomer(tx, c, id, NOW))).toBe('gone');
  expect(await withTenant(w.tenant, (tx) => newCustomerCandidates(tx, c, NOW))).toEqual([]);
  await runTick(c);
  expect(await enrollments(c)).toEqual([]);
  expect(await recipients(c)).toEqual([]);
});

it('selects and enrolls a customer once with conversations on two campaign accounts', async () => {
  const c = await campaign({ channelAccountIds: [w.accA, w.accB] });
  const id = await customer({ source: 'zalo' });
  await linkCustomerToCampaignAccount(w.tenant, id, w.accB);
  expect(
    (await withTenant(w.tenant, (tx) => newCustomerCandidates(tx, c, NOW))).map((row) => row.id),
  ).toEqual([id]);
  await deliver(id);
  await deliver(id);
  await runTick(c);
  expect(await enrollments(c)).toMatchObject([{ customer: id }]);
  expect(await recipients(c)).toMatchObject([{ customer: id, channelAccountId: w.accA }]);
});

it.each(['event', 'drip'] as const)(
  'rejects a provisional zalo customer through consumer, enrollment and sweep for %s',
  async (kind) => {
    const c = await campaign({ kind });
    const id = await customer({ source: 'zalo', provisional: true });
    await deliver(id);
    expect(await enrollments(c)).toEqual([]);
    expect(await recipients(c)).toEqual([]);
    expect(await withTenant(w.tenant, (tx) => enrollNewCustomer(tx, c, id, NOW))).toBe('gone');
    expect(await withTenant(w.tenant, (tx) => newCustomerCandidates(tx, c, NOW))).toEqual([]);
    await runTick(c);
    expect(await enrollments(c)).toEqual([]);
    expect(await recipients(c)).toEqual([]);
  },
);

it('reconciles a lost event, then ignores its late delivery', async () => {
  const c = await campaign();
  const id = await customer({ source: 'booking' });
  await runTick(c);
  expect(await enrollments(c)).toMatchObject([{ customer: id }]);
  await deliver(id);
  expect(await enrollments(c)).toHaveLength(1);
  expect(await recipients(c)).toHaveLength(1);
});

it('excludes customers from a real import job from events and the tick scan', async () => {
  importedWorld = await buildProfileWorld('new-customer-import');
  const tenant = importedWorld.ta;
  const branch = importedWorld.B;
  const actor = importedWorld.actors.owner.userId;
  const account = await withTenant(
    tenant,
    async (tx) =>
      (
        await tx.execute<{ id: string }>(
          sql`SELECT id::text AS id FROM channel_accounts WHERE branch_id = ${branch}::uuid`,
        )
      ).rows[0]!.id,
  );
  await asOwnerTenant(tenant, (client) =>
    client.query('UPDATE customers SET created_at = $1::timestamptz', [iso(NOW - 3 * DAY)]),
  );
  const c = await campaign({ target: { tenant, branch, account, actor } });
  const id = uuidv7();
  const name = `Imported ${id}`;
  const inline = (text: string) => `<c t="inlineStr"><is><t>${text}</t></is></c>`;
  const bytes = buildZip(
    xlsxParts({
      sheetXml:
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
        `<row r="1">${CUSTOMER_IMPORT_HEADERS.map(inline).join('')}</row>` +
        `<row r="2">${[name, '', '', '', '', 'Branch B'].map(inline).join('')}</row>` +
        `</sheetData></worksheet>`,
    }),
  );
  const storage = importedWorld.server.app.get(ImportStorage);
  const key = storage.importKey(tenant, id);
  await storage.putObject(tenant, key, bytes);
  await withTenant(tenant, (tx) =>
    tx.execute(sql`INSERT INTO customer_imports
      (id, tenant_id, created_by, confirmed_by, confirmed_at, status, file_key, file_bytes,
       row_count, branch_ids, preview_valid, preview_duplicate, preview_invalid, file_expires_at)
      VALUES (${id}, ${tenant}, ${actor}, ${actor}, now(), 'running',
        ${key}, ${bytes.byteLength}, 1, ${sql.param([branch])}::uuid[], 1, 0, 0, now() + interval '167 hours')`),
  );
  const runner = CUSTOMER_IMPORT_HANDLERS(storage, importedWorld.server.app.get(CryptoService))[
    'customer.import'
  ]![1] as JobRunner;
  await runner.run({ importId: id }, context(tenant));
  const imports = await withTenant(
    tenant,
    async (tx) =>
      (
        await tx.execute(sql`SELECT status, created_count AS created FROM customer_imports
        WHERE id = ${id}::uuid`)
      ).rows,
  );
  expect(imports).toEqual([{ status: 'completed', created: 1 }]);
  const imported = await withTenant(
    tenant,
    async (tx) =>
      (
        await tx.execute<{ id: string; source: string }>(sql`
        SELECT id::text AS id, source FROM customers WHERE full_name = ${name}`)
      ).rows,
  );
  expect(imported).toMatchObject([{ source: 'import' }]);
  await linkCustomerToCampaignAccount(tenant, imported[0]!.id, account);
  expect(await eventsFor(tenant, imported[0]!.id)).toEqual([]);
  expect(await enrollments(c, tenant)).toEqual([]);
  await runTick(c, tenant);
  expect(await enrollments(c, tenant)).toEqual([]);
  expect(await recipients(c, tenant)).toEqual([]);
}, 60_000);

// S15-15e: friend-list customers emit customer.created with zalo_sync, never a new-customer source.
it('does not enroll a zalo_sync customer from its event or the tick; a zalo customer still enrolls', async () => {
  const c = await campaign();
  const synced = await customer({ source: 'zalo_sync' });
  await createCustomerCreatedSubscription().handle({
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: { customerId: synced, source: 'zalo_sync' },
  });
  expect(await enrollments(c)).toEqual([]);
  await deliver(synced); // a forged manual event: the DB source still wins
  await runTick(c);
  expect(await enrollments(c)).toEqual([]);
  expect(await recipients(c)).toEqual([]);
  const zalo = await customer({ source: 'zalo' });
  await createCustomerCreatedSubscription().handle({
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: { customerId: zalo, source: 'zalo' },
  });
  expect(await enrollments(c)).toMatchObject([{ customer: zalo }]);
});

// S11-05a: portal self-registration emits customer.created with customer_app, never a campaign start.
it('does not enroll a customer_app customer from its event or the tick', async () => {
  const c = await campaign();
  const app = await customer({ source: 'customer_app' });
  await createCustomerCreatedSubscription().handle({
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: { customerId: app, source: 'customer_app' },
  });
  expect(await enrollments(c)).toEqual([]);
  await deliver(app); // a forged manual event: the DB source still wins
  await runTick(c);
  expect(await enrollments(c)).toEqual([]);
  expect(await recipients(c)).toEqual([]);
});

it('uses the DB source when an import customer receives a forged manual event', async () => {
  const c = await campaign();
  const id = await customer({ source: 'import' });
  await deliver(id);
  await runTick(c);
  expect(await enrollments(c)).toEqual([]);
  expect(await recipients(c)).toEqual([]);
});

it.each([
  'before activation',
  'during pause',
  'other account',
  'outside window',
  'future',
] as const)('rejects customers created %s through the event and tick paths', async (scenario) => {
  const c = await campaign({
    history: [
      { status: 'running', at: scenario === 'outside window' ? NOW - 3 * DAY : NOW - 2 * HOUR },
      { status: 'paused', at: NOW - 90 * 60_000 },
      { status: 'running', at: NOW - 30 * 60_000 },
    ],
  });
  const createdAt = {
    'before activation': NOW - 2 * HOUR - 1,
    'during pause': NOW - HOUR,
    'other account': NOW - 15 * 60_000,
    'outside window': NOW - 26 * HOUR,
    future: NOW + HOUR,
  }[scenario];
  const id = await customer({
    accountId: scenario === 'other account' ? w.accB : w.accA,
    createdAt,
  });
  // A future creation is only a tick-window check: real domain events cannot precede creation.
  if (scenario !== 'future') await deliver(id);
  await runTick(c);
  expect(await enrollments(c)).toEqual([]);
  expect(await recipients(c)).toEqual([]);
});

it('recovers a customer created while running before a pause and resume', async () => {
  const c = await campaign({
    history: [
      { status: 'running', at: NOW - 2 * HOUR },
      { status: 'paused', at: NOW - 30 * 60_000 },
      { status: 'running', at: NOW - 15 * 60_000 },
    ],
  });
  const id = await customer();
  await runTick(c);
  expect(await enrollments(c)).toMatchObject([{ customer: id }]);
});

it('never enrolls a merged new profile or its keeper created before activation', async () => {
  const c = await campaign();
  const keeper = await customer({ createdAt: NOW - 3 * HOUR });
  const merged = await customer();
  await w.exec('UPDATE customers SET merged_into_id = $2, merged_at = now() WHERE id = $1', [
    merged,
    keeper,
  ]);
  await deliver(merged);
  await deliver(keeper);
  await runTick(c);
  expect(await enrollments(c)).toEqual([]);
  expect(await recipients(c)).toEqual([]);
});

it('keeps one enrollment when a new profile is later merged into an enrolled keeper', async () => {
  const c = await campaign();
  const keeper = await customer();
  await deliver(keeper);
  const merged = await customer({ createdAt: NOW - 30 * 60_000 });
  await w.exec('UPDATE customers SET merged_into_id = $2, merged_at = now() WHERE id = $1', [
    merged,
    keeper,
  ]);
  await deliver(merged);
  await runTick(c);
  expect(await enrollments(c)).toMatchObject([{ customer: keeper }]);
  expect(await recipients(c)).toHaveLength(1);
});

it('enrolls only the eligible merge destination once after a merged-profile event', async () => {
  const c = await campaign({ channelAccountIds: [w.accA, w.accB] });
  const keeper = await customer({ source: 'zalo', accountId: w.accA });
  const merged = await customer({ source: 'zalo', accountId: null });
  await w.exec('UPDATE customers SET merged_into_id = $2, merged_at = now() WHERE id = $1', [
    merged,
    keeper,
  ]);
  await deliver(merged);
  expect(await enrollments(c)).toEqual([]);
  expect(
    (await withTenant(w.tenant, (tx) => newCustomerCandidates(tx, c, NOW))).map((row) => row.id),
  ).toEqual([keeper]);
  await runTick(c);
  await deliver(keeper);
  await deliver(merged);
  expect(await enrollments(c)).toMatchObject([{ customer: keeper }]);
  expect(await recipients(c)).toMatchObject([{ customer: keeper }]);
});

it('does not cross tenant RLS for a tenant B event containing a tenant A customer id', async () => {
  const a = await campaign();
  const id = await customer();
  const t = await withTenant(
    w.otherTenant,
    async (tx) =>
      (
        await tx.execute<Target>(sql`
    SELECT current_setting('app.tenant_id') AS tenant, branch_id::text AS branch,
      id::text AS account, ${w.actors.foreign.userId}::text AS actor FROM channel_accounts LIMIT 1`)
      ).rows[0]!,
  );
  const b = await campaign({ target: t });
  await deliver(id, w.otherTenant);
  expect(await withTenant(w.otherTenant, (tx) => enrollNewCustomer(tx, b, id, NOW))).toBe('gone');
  await runTick(a, w.otherTenant);
  await runTick(b, w.otherTenant);
  expect(await enrollments(a)).toEqual([]);
  expect(await enrollments(b, w.otherTenant)).toEqual([]);
  expect(await recipients(a)).toEqual([]);
  expect(await recipients(b, w.otherTenant)).toEqual([]);
});

it('rejects delayMinutes 10080 when campaign end precedes the due step', async () => {
  const c = await campaign({ delayMinutes: 10080, endsAt: NOW + DAY });
  const id = await customer();
  expect(await withTenant(w.tenant, (tx) => enrollNewCustomer(tx, c, id, NOW))).toBe(
    'ends_before_due',
  );
  await deliver(id);
  await runTick(c);
  expect(await enrollments(c)).toEqual([]);
  expect(await recipients(c)).toEqual([]);
});

it('includes the full seven-day delay in the tick reconciliation window', async () => {
  const c = await campaign({
    delayMinutes: 10080,
    history: [{ status: 'running', at: NOW - 9 * DAY }],
  });
  const id = await customer({ createdAt: NOW - 7 * DAY });
  await runTick(c, w.tenant, NOW);
  expect(await enrollments(c)).toMatchObject([{ customer: id }]);
  expect(await recipients(c)).toMatchObject([{ customer: id, dueAt: NOW }]);
});

it.each([
  { delta: -1, eligible: false },
  { delta: 0, eligible: true },
  { delta: 1, eligible: true },
])(
  'uses the inclusive now - delay - 24h sweep boundary at $delta ms',
  async ({ delta, eligible }) => {
    const c = await campaign({ history: [{ status: 'running', at: NOW - 3 * DAY }] });
    const createdAt = NOW - HOUR - DAY + delta;
    const id = await customer({ createdAt });
    expect(
      (await withTenant(w.tenant, (tx) => newCustomerCandidates(tx, c, NOW))).map((row) => row.id),
    ).toEqual(eligible ? [id] : []);
    await runTick(c, w.tenant, NOW);
    expect((await enrollments(c)).map((row) => row.customer)).toEqual(eligible ? [id] : []);
    expect(await recipients(c)).toEqual(
      eligible
        ? [
            {
              customer: id,
              step: 1,
              status: 'pending',
              dueAt: createdAt + HOUR,
              channelAccountId: w.accA,
            },
          ]
        : [],
    );
  },
);

it('reconciles a lost event with the first drip step day delay in the lookback', async () => {
  const c = await campaign({
    kind: 'drip',
    delayMinutes: 60,
    firstDelayDays: 3,
    history: [{ status: 'running', at: NOW - 4 * DAY }],
  });
  const createdAt = NOW - 30 * HOUR;
  const id = await customer({ createdAt });
  await runTick(c, w.tenant, NOW);
  expect(await enrollments(c)).toMatchObject([{ customer: id }]);
  expect(await recipients(c)).toMatchObject([
    { customer: id, step: 1, dueAt: createdAt + 3 * DAY + HOUR },
  ]);
});

it.each(['before activation', 'during pause'] as const)(
  'reconciles a valid customer behind more than 1000 customers created %s in one tick',
  async (interval) => {
    const c = await campaign({
      history:
        interval === 'before activation'
          ? [{ status: 'running', at: NOW - 2 * HOUR }]
          : [
              { status: 'running', at: NOW - 4 * HOUR },
              { status: 'paused', at: NOW - 2 * HOUR },
              { status: 'running', at: NOW - 30 * 60_000 },
            ],
    });
    const rejectedAt = interval === 'before activation' ? NOW - 3 * HOUR : NOW - HOUR;
    await customersAt(1001, iso(rejectedAt));
    const id = await customer({ createdAt: NOW - 15 * 60_000 });
    const candidates = await withTenant(w.tenant, (tx) => newCustomerCandidates(tx, c, NOW));
    expect(candidates.map((candidate) => candidate.id)).toEqual([id]);
    await runTick(c, w.tenant, NOW);
    expect(await enrollments(c)).toMatchObject([{ customer: id }]);
    expect(await recipients(c)).toMatchObject([{ customer: id, step: 1 }]);
    expect(await withTenant(w.tenant, (tx) => newCustomerCandidates(tx, c, NOW))).toEqual([]);
  },
);

it.each([
  { at: NOW - 2 * HOUR, conflicting: false, eligible: false },
  { at: NOW - HOUR, conflicting: false, eligible: true },
  { at: NOW - 30 * 60_000, conflicting: false, eligible: false },
  { at: NOW - 15 * 60_000, conflicting: true, eligible: false },
])(
  'filters running history strictly before $at with conflicting=$conflicting',
  async ({ at, conflicting, eligible }) => {
    const c = await campaign({
      history: [
        { status: 'running', at: NOW - 2 * HOUR },
        { status: 'paused', at: NOW - HOUR },
        { status: 'running', at: NOW - 30 * 60_000 },
        ...(conflicting ? [{ status: 'paused', at: NOW - 30 * 60_000 }] : []),
      ],
    });
    const id = await customer({ createdAt: at });
    const candidates = await withTenant(w.tenant, (tx) => newCustomerCandidates(tx, c, NOW));
    expect(candidates.map((candidate) => candidate.id)).toEqual(eligible ? [id] : []);
  },
);

it('excludes a keeper from candidates when its merged profile already enrolled', async () => {
  const c = await campaign();
  const merged = await customer();
  await deliver(merged);
  const keeper = await customer({ createdAt: NOW - 30 * 60_000 });
  await w.exec('UPDATE customers SET merged_into_id = $2, merged_at = now() WHERE id = $1', [
    merged,
    keeper,
  ]);
  expect(await withTenant(w.tenant, (tx) => newCustomerCandidates(tx, c, NOW))).toEqual([]);
  await runTick(c, w.tenant, NOW);
  expect(await enrollments(c)).toMatchObject([{ customer: merged }]);
  expect(await recipients(c)).toHaveLength(1);
});

it('pages past 200 customers created during a pause to recover a newer missed event', async () => {
  const c = await campaign({
    history: [
      { status: 'running', at: NOW - 3 * HOUR },
      { status: 'paused', at: NOW - 2 * HOUR },
      { status: 'running', at: NOW - 30 * 60_000 },
    ],
  });
  await customersAt(201, iso(NOW - HOUR));
  const id = await customer({ createdAt: NOW - 15 * 60_000 });
  await runTick(c);
  expect(await enrollments(c)).toMatchObject([{ customer: id }]);
});

it('keyset-pages and reconciles 205 customers sharing an exact microsecond creation time', async () => {
  const c = await campaign();
  const createdAt = iso(NOW - HOUR).replace(/\.\d{3}Z$/, '.123456Z');
  const ids = await customersAt(205, createdAt);
  const first = await withTenant(w.tenant, (tx) => newCustomerCandidates(tx, c, NOW));
  expect(first).toHaveLength(200);
  expect(first.every((row) => row.createdAt === createdAt)).toBe(true);
  const second = await withTenant(w.tenant, (tx) =>
    newCustomerCandidates(tx, c, NOW, 200, first.at(-1)),
  );
  expect(second).toHaveLength(5);
  expect([...first, ...second].map((row) => row.id)).toEqual([...ids].sort());
  expect(
    await withTenant(w.tenant, (tx) => newCustomerCandidates(tx, c, NOW, 200, second.at(-1))),
  ).toEqual([]);
  await runTick(c, w.tenant, NOW);
  expect((await enrollments(c)).map((row) => row.customer).sort()).toEqual([...ids].sort());
  expect(await recipients(c)).toHaveLength(ids.length);
}, 60_000);
