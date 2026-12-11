// S7-20b: continuous campaign end-to-end flows. The only outbound boundary is FakeChannel.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { campaignTickSlot, CUSTOMER_IMPORT_HEADERS, customerDetailSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  appointmentCompletedSubscription,
  customerCreatedSubscription,
} from '../../src/modules/campaign/campaign-trigger.consumer.js';
import { createCampaignTickHandlers } from '../../src/modules/campaign/campaign-tick.job.js';
import { createApp } from '../../src/app.module.js';
import { CUSTOMER_IMPORT_HANDLERS } from '../../src/modules/customer/import/import.job.js';
import { FakeChannel } from '@spamkt/shared/testing';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { ImportStorage } from '../../src/platform/storage/import-storage.js';
import { openDatabase, withTenant } from '../../src/platform/db/index.js';
import type { Tx } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import {
  at,
  buildCampaignE2eWorld,
  startHarness,
  stopHarness,
  type CampaignE2eHarness,
  type CampaignE2eWorld,
} from '../support/campaign-e2e-world.js';
import { buildProfileWorld } from '../customer/customer-profile-fixture.js';
import { buildZip, xlsxParts } from '../xlsx/fixtures.js';
import {
  harness as ingestHarness,
  message as inboundMessage,
  type IngestFixture,
} from '../support/core-ingest.js';
import { createTestStreams } from '../support/zalo-stream.js';
import { config } from '../support/session-http.js';
import { send } from '../support/http.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import {
  createContinuous,
  registerHarness,
  runSlot,
  seedTick,
  shiftSource,
  texts,
} from '../support/campaign-e2e-continuous.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const LONG = 60_000;
const alphabeticDigits = (value: string) =>
  value.replace(/[0-9]/g, (digit) => String.fromCharCode(97 + Number(digit)));
const canary = (label: string) =>
  `S7SWEEP-${alphabeticDigits(label)}-${alphabeticDigits(uuidv7())}`;
const iso = (ms: number) => new Date(ms).toISOString();
const dateAt = (date: string, hm: string) => Date.parse(`${date}T${hm}:00+07:00`);
// Birthday years follow the wall clock: the scripted clock may only move forward.
const isLeapYear = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const nextYear = (from: number, leap: boolean) => {
  let y = from;
  while (isLeapYear(y) !== leap) y += 1;
  return y;
};
const NON_LEAP_YEAR = nextYear(new Date().getUTCFullYear() + 1, false);
const LEAP_YEAR = nextYear(NON_LEAP_YEAR + 1, true);

let w: CampaignE2eWorld;
let h: CampaignE2eHarness | undefined;
let bookingApp: Awaited<ReturnType<typeof createApp>> | undefined;

beforeEach(async () => {
  w = await buildCampaignE2eWorld();
}, LONG);

afterEach(async () => {
  try {
    if (h) await stopHarness(h);
  } finally {
    h = undefined;
    await bookingApp?.close();
    bookingApp = undefined;
    await w?.close();
  }
}, LONG);

async function service(branchId = w.branchQ1) {
  const id = uuidv7();
  await w.rows(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
    VALUES (${id}, ${w.tenant}, ${canary('service')}, 60)`);
  await w.rows(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
    VALUES (${w.tenant}, ${branchId}, ${id})`);
  await w.rows(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
    VALUES (${w.tenant}, ${branchId}, ${w.owner.userId}) ON CONFLICT DO NOTHING`);
  await w.rows(sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id)
    VALUES (${w.tenant}, ${branchId}, ${w.owner.userId}, ${id}) ON CONFLICT DO NOTHING`);
  return id;
}

async function customer(branchId = w.branchQ1, name = canary('customer')) {
  const reply = await w.call(w.owner, 'POST', '/customers', {
    fullName: name,
  });
  expect(reply.status, reply.text).toBe(201);
  const id = customerDetailSchema.parse(JSON.parse(reply.text)).id;
  // S15-06e: POST /customers stores no primary branch (ADR 0003 M19); new_customer still reads it
  // until S15-08, so the fixture places the customer at the campaign's branch.
  await w.rows(
    sql`UPDATE customers SET primary_branch_id = ${branchId}::uuid WHERE id = ${id}::uuid`,
  );
  const account = branchId === w.branchQ3 ? w.accountQ3 : w.account;
  await w.rows(sql`INSERT INTO conversations
    (id, tenant_id, branch_id, channel_account_id, customer_id, thread_type, thread_id,
     status, status_at, last_message_at)
    VALUES (gen_random_uuid(), ${w.tenant}, ${branchId}, ${account}, ${id}, 'user',
      ${`thread-${id}`}, 'done', now() - interval '3 days', now() - interval '3 days')`);
  return id;
}

async function completeAppointment(branchId = w.branchQ1) {
  const serviceId = await service(branchId);
  const customerId = await customer(branchId);
  const appointmentId = uuidv7();
  const startsAt = Date.now() - 2 * HOUR;
  await w.rows(sql`INSERT INTO appointments
    (id, tenant_id, customer_id, branch_id, service_id, performer_user_id,
     starts_at, ends_at, blocked_until, status, source, created_by)
    VALUES (${appointmentId}, ${w.tenant}, ${customerId}, ${branchId}, ${serviceId}, ${w.owner.userId},
      ${iso(startsAt)}::timestamptz, ${iso(startsAt + HOUR)}::timestamptz,
      ${iso(startsAt + HOUR)}::timestamptz, 'in_progress', 'staff', ${w.owner.userId})`);
  const completed = await w.call(w.owner, 'POST', `/appointments/${appointmentId}/complete`, {
    version: 1,
  });
  expect(completed.status, completed.text).toBe(200);
  const events = await w.rows<{ id: string; payload: unknown }>(sql`
    SELECT id::text AS id, payload FROM outbox_events
    WHERE event_type = 'appointment.completed' AND payload->>'appointmentId' = ${appointmentId}`);
  expect(events).toHaveLength(1);
  const history = await w.rows<{ completedAt: number }>(sql`
    SELECT (extract(epoch FROM created_at) * 1000)::float8 AS "completedAt"
    FROM appointment_status_history
    WHERE appointment_id = ${appointmentId}::uuid AND to_status = 'completed'`);
  return {
    appointmentId,
    customerId,
    completedAt: Math.trunc(history[0]!.completedAt),
    event: {
      eventId: events[0]!.id,
      tenantId: w.tenant,
      data: appointmentCompletedSubscription.schema.parse(events[0]!.payload),
    },
  };
}

async function runCustomerCreated(customerId: string) {
  const events = await w.rows<{ id: string; payload: unknown }>(sql`
    SELECT id::text AS id, payload FROM outbox_events
    WHERE event_type = 'customer.created' AND payload->>'customerId' = ${customerId}`);
  expect(events).toHaveLength(1);
  await customerCreatedSubscription.handle({
    tenantId: w.tenant,
    eventId: events[0]!.id,
    data: customerCreatedSubscription.schema.parse(events[0]!.payload),
  });
}

async function receiveReply(customerId: string) {
  const conversation = (
    await w.rows<{ thread: string }>(sql`SELECT thread_id AS thread FROM conversations
      WHERE customer_id = ${customerId}::uuid AND channel_account_id = ${w.account}::uuid LIMIT 1`)
  )[0]!.thread;
  const ingest = ingestHarness();
  const streams = createTestStreams(ingest.redis);
  const fake = new FakeChannel({ echo: 'none' });
  const scope = { tenantId: w.tenant, channelAccountId: w.account, kind: 'zalo_personal' as const };
  const fixture: IngestFixture = { ...scope, streams, fake };
  try {
    await streams.register(w.account);
    await fake.start(scope);
    fake.onEvent(async (event) => {
      await streams.appendEvent(scope, event, null);
    });
    const outcomes = ingest.consume(fixture);
    await fake.inject(
      inboundMessage(fixture, {
        threadId: conversation,
        senderUid: conversation,
        text: canary('reply'),
      }),
    );
    await ingest.drained(fixture, outcomes, 1);
  } finally {
    await ingest.stop();
    await fake.stop();
    await streams.cleanup();
    await ingest.cleanup();
  }
}

const recipient = (campaignId: string) =>
  w.rows<{
    customer: string;
    status: string;
    reason: string | null;
    messageId: string | null;
    step: number;
  }>(sql`SELECT customer_id::text AS customer, status, reason_code AS reason,
      message_id::text AS "messageId", step_no AS step
    FROM campaign_recipients WHERE campaign_id = ${campaignId}::uuid ORDER BY step_no, id`);

async function fixtureCampaign(options: {
  kind?: 'event' | 'drip' | 'reactivation';
  trigger: unknown;
  steps: unknown[];
  endsAt: number;
  branchId?: string;
  accountId?: string;
  segmentId?: string | null;
}) {
  const id = uuidv7();
  const branchId = options.branchId ?? w.branchQ1;
  const accountId = options.accountId ?? w.account;
  await w.rows(sql`INSERT INTO campaigns
    (id, tenant_id, branch_id, channel_account_id, kind, name, status, segment_id,
     template, trigger, steps, starts_at, ends_at, created_by, filter_snapshot,
     filter_version, rules_snapshot, approved_by, approved_at)
    VALUES (${id}, ${w.tenant}, ${branchId}, ${accountId}, ${options.kind ?? 'event'},
      ${canary('campaign')}, 'running', ${options.segmentId ?? null}, NULL,
      ${JSON.stringify(options.trigger)}::jsonb, ${JSON.stringify(options.steps)}::jsonb,
      ${iso(Date.now() - DAY)}::timestamptz, ${iso(options.endsAt)}::timestamptz,
      ${w.creator.userId}, '{}'::jsonb, 1,
      '{"sendWindowStart":"08:00","sendWindowEnd":"20:00","maxPerCustomer7d":2,"autoPauseErrorPct":10}'::jsonb,
      ${w.owner.userId}, ${iso(Date.now() - DAY)}::timestamptz)`);
  return id;
}

it(
  'F1 event delay sends once at due, replays idempotently, and rejects a different branch',
  async () => {
    const template = canary('appointment-completed');
    const campaign = await createContinuous(w, {
      kind: 'event',
      trigger: { type: 'appointment_completed', serviceIds: null, delayMinutes: 1440 },
      steps: [{ delayDays: 0, template }],
    });
    const source = await completeAppointment();
    await appointmentCompletedSubscription.handle(source.event);
    const enrollment = (
      await w.rows<{ id: string }>(sql`SELECT id::text AS id
      FROM campaign_enrollments WHERE campaign_id = ${campaign.id}::uuid`)
    )[0]!.id;
    await shiftSource(w, enrollment, { anchorAt: at('10:00') });

    h = await startHarness(w);
    registerHarness(w, h);
    expect(await runSlot(w, campaign.id, at('09:59', 1))).toEqual([]);
    expect(await recipient(campaign.id)).toMatchObject([{ status: 'pending', messageId: null }]);
    const sent = await runSlot(w, campaign.id, at('10:00', 1));
    expect(sent).toHaveLength(1);
    expect(texts(h)).toEqual([template]);
    expect(await recipient(campaign.id)).toMatchObject([
      { status: 'sent', messageId: expect.any(String) },
    ]);
    expect(await runSlot(w, campaign.id, at('10:00', 1))).toEqual([]);
    expect(texts(h)).toHaveLength(1);

    const otherBranch = await completeAppointment(w.branchQ3);
    await appointmentCompletedSubscription.handle(otherBranch.event);
    expect(
      await w.rows(sql`SELECT 1 FROM campaign_enrollments
      WHERE campaign_id = ${campaign.id}::uuid AND customer_id = ${otherBranch.customerId}::uuid`),
    ).toEqual([]);
  },
  LONG * 2,
);

it(
  'F2 birthday sends leap-day customers on February 28 in a non-leap year and February 29 in a leap year',
  async () => {
    const leap = await customer(w.branchQ1, canary('birthday-leap'));
    const march = await customer(w.branchQ1, canary('birthday-march'));
    await w.rows(sql`UPDATE customers SET birth_date = CASE
      WHEN id = ${leap}::uuid THEN '1992-02-29'::date
      WHEN id = ${march}::uuid THEN '1990-03-11'::date END
      WHERE id IN (${leap}::uuid, ${march}::uuid)`);
    const nonLeapCampaign = await fixtureCampaign({
      trigger: { type: 'birthday' },
      steps: [{ delayDays: 0, template: canary('birthday-2027') }],
      endsAt: dateAt(`${NON_LEAP_YEAR}-03-30`, '10:00'),
    });
    const leapCampaign = await fixtureCampaign({
      trigger: { type: 'birthday' },
      steps: [{ delayDays: 0, template: canary('birthday-2028') }],
      endsAt: dateAt(`${LEAP_YEAR}-03-30`, '10:00'),
    });
    await seedTick(w, nonLeapCampaign);
    await seedTick(w, leapCampaign);
    h = await startHarness(w);
    registerHarness(w, h);

    const nonLeap = await runSlot(w, nonLeapCampaign, dateAt(`${NON_LEAP_YEAR}-02-28`, '10:00'));
    expect(nonLeap).toHaveLength(1);
    expect((await recipient(nonLeapCampaign)).filter((r) => r.status === 'sent')).toHaveLength(1);
    expect((await recipient(nonLeapCampaign)).find((r) => r.customer === leap)).toMatchObject({
      status: 'sent',
    });
    expect((await recipient(nonLeapCampaign)).find((r) => r.customer === march)).toBeUndefined();
    expect(await runSlot(w, nonLeapCampaign, dateAt(`${NON_LEAP_YEAR}-03-01`, '10:00'))).toEqual(
      [],
    );

    const leapDay = await runSlot(w, leapCampaign, dateAt(`${LEAP_YEAR}-02-29`, '10:00'));
    expect(leapDay).toHaveLength(1);
    expect((await recipient(leapCampaign)).find((r) => r.customer === leap)).toMatchObject({
      status: 'sent',
    });
    expect((await recipient(leapCampaign)).find((r) => r.customer === march)).toBeUndefined();
    expect(await runSlot(w, leapCampaign, dateAt(`${LEAP_YEAR}-03-01`, '10:00'))).toEqual([]);
  },
  LONG * 3,
);

it(
  'F3 new customer sends after its delay, while an import creates no enrollment',
  async () => {
    const campaign = await createContinuous(w, {
      kind: 'event',
      trigger: { type: 'new_customer', delayMinutes: 60 },
      steps: [{ delayDays: 0, template: canary('new-customer') }],
    });
    const id = await customer();
    await runCustomerCreated(id);
    const enrollment = (
      await w.rows<{ id: string }>(sql`SELECT id::text AS id
      FROM campaign_enrollments WHERE campaign_id = ${campaign.id}::uuid`)
    )[0]!.id;
    await shiftSource(w, enrollment, { anchorAt: at('10:00') });
    h = await startHarness(w);
    registerHarness(w, h);
    expect(await runSlot(w, campaign.id, at('10:59'))).toEqual([]);
    expect(await runSlot(w, campaign.id, at('11:00'))).toHaveLength(1);

    const imported = await buildProfileWorld(`S7SWEEP-import-${uuidv7()}`);
    try {
      const importedCampaign = uuidv7();
      const importedAccount = (
        await withTenant(imported.ta, async (tx) =>
          tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM channel_accounts
            WHERE branch_id = ${imported.B}::uuid ORDER BY id LIMIT 1`),
        )
      ).rows[0]!.id;
      await withTenant(imported.ta, (tx) =>
        tx.execute(sql`INSERT INTO campaigns
          (id, tenant_id, branch_id, channel_account_id, kind, name, status, trigger, steps,
           starts_at, ends_at, created_by, filter_snapshot, filter_version, rules_snapshot,
           approved_by, approved_at)
          VALUES (${importedCampaign}, ${imported.ta}, ${imported.B}, ${importedAccount}, 'event',
            ${canary('import-campaign')}, 'running',
            '{"type":"new_customer","delayMinutes":60}'::jsonb,
            ${JSON.stringify([{ delayDays: 0, template: canary('import') }])}::jsonb,
            now() - interval '1 day', now() + interval '30 days', ${imported.actors.owner.userId},
            '{}'::jsonb, 1,
            '{"sendWindowStart":"08:00","sendWindowEnd":"20:00","maxPerCustomer7d":2,"autoPauseErrorPct":10}'::jsonb,
            ${imported.actors.owner.userId}, now())`),
      );
      // Without a running history row the scan never selects anyone, which would hide a bug.
      await asOwnerTenant(imported.ta, (client) =>
        client.query(
          `INSERT INTO campaign_status_history
             (id, tenant_id, campaign_id, from_status, to_status, created_at)
           VALUES ($1, $2, $3, 'scheduled', 'running', now() - interval '1 hour')`,
          [uuidv7(), imported.ta, importedCampaign],
        ),
      );
      const importId = uuidv7();
      const importedName = canary('imported-customer');
      const inline = (text: string) => `<c t="inlineStr"><is><t>${text}</t></is></c>`;
      const bytes = buildZip(
        xlsxParts({
          sheetXml:
            `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
            `<row r="1">${CUSTOMER_IMPORT_HEADERS.map(inline).join('')}</row>` +
            `<row r="2">${[importedName, '', '', '', '', 'Branch B'].map(inline).join('')}</row>` +
            `</sheetData></worksheet>`,
        }),
      );
      const storage = imported.server.app.get(ImportStorage);
      const crypto = imported.server.app.get(CryptoService);
      const key = storage.importKey(imported.ta, importId);
      await storage.putObject(imported.ta, key, bytes);
      await withTenant(imported.ta, (tx) =>
        tx.execute(sql`INSERT INTO customer_imports
          (id, tenant_id, created_by, confirmed_by, confirmed_at, status, file_key, file_bytes,
           row_count, branch_ids, preview_valid, preview_duplicate, preview_invalid, file_expires_at)
          VALUES (${importId}, ${imported.ta}, ${imported.actors.owner.userId},
            ${imported.actors.owner.userId}, now(), 'running', ${key}, ${bytes.byteLength}, 1,
            ${sql.param([imported.B])}::uuid[], 1, 0, 0, now() + interval '1 day')`),
      );
      const runner = CUSTOMER_IMPORT_HANDLERS(storage, crypto)['customer.import']![1] as JobRunner;
      await runner.run(
        { importId },
        {
          tenantId: imported.ta,
          jobId: uuidv7(),
          inTenant: <T>(fn: (tx: Tx) => Promise<T>) => withTenant(imported.ta, fn),
          delay: async () => {
            throw new Error('UNEXPECTED_IMPORT_DELAY');
          },
          rateLimit: async () => {
            throw new Error('UNEXPECTED_IMPORT_RATE_LIMIT');
          },
        },
      );
      const tick = createCampaignTickHandlers({ now: () => Date.now() })[
        'campaign.tick'
      ]![1] as JobRunner;
      const runImportedTicks = async () => {
        for (let i = 0; i < 3; i += 1)
          await tick.run(
            { campaignId: importedCampaign, version: 1, slot: campaignTickSlot(Date.now()) },
            {
              tenantId: imported.ta,
              jobId: uuidv7(),
              inTenant: <T>(fn: (tx: Tx) => Promise<T>) => withTenant(imported.ta, fn),
              delay: async () => {
                throw new Error('UNEXPECTED_TICK_DELAY');
              },
              rateLimit: async () => {
                throw new Error('UNEXPECTED_TICK_RATE_LIMIT');
              },
            },
          );
      };
      await runImportedTicks();
      const importedCustomer = await withTenant(imported.ta, (tx) =>
        tx.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM customers WHERE full_name = ${importedName}`),
      );
      expect(importedCustomer.rows).toHaveLength(1);
      const importedId = importedCustomer.rows[0]!.id;
      const enrolledIds = async () =>
        (
          await withTenant(imported.ta, (tx) =>
            tx.execute<{ id: string }>(sql`SELECT customer_id::text AS id FROM campaign_enrollments
              WHERE campaign_id = ${importedCampaign}::uuid`),
          )
        ).rows.map((row) => row.id);
      expect(await enrolledIds()).not.toContain(importedId);
      // Positive control: a manually created customer in the same branch is enrolled by the same scan.
      const manualId = uuidv7();
      await withTenant(imported.ta, (tx) =>
        tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name)
          VALUES (${manualId}, ${imported.ta}, ${imported.B}, 'manual', ${canary('manual-customer')})`),
      );
      await runImportedTicks();
      const enrolled = await enrolledIds();
      expect(enrolled).toContain(manualId);
      expect(enrolled).not.toContain(importedId);
    } finally {
      await imported.server.app.close();
      // Closing the temporary Nest app closes the process-wide pool used by the main world.
      openDatabase();
    }
  },
  LONG * 2,
);

it(
  'F4 stops a replied enrollment and a booked enrollment, while a quiet customer receives all three steps',
  async () => {
    const steps = [
      { delayDays: 0, template: `${canary('step-one')} {link_dat_lich}` },
      { delayDays: 3, template: canary('step-two') },
      { delayDays: 5, template: canary('step-three') },
    ];
    const campaign = await createContinuous(w, {
      kind: 'drip',
      trigger: { type: 'segment_entry' },
      steps,
    });
    const bookingService = await service();
    await w.rows(sql`INSERT INTO branch_booking_settings
      (tenant_id, branch_id, min_lead_minutes, max_advance_days)
      VALUES (${w.tenant}, ${w.branchQ1}, 0, 30) ON CONFLICT DO NOTHING`);
    await w.rows(sql`INSERT INTO branch_opening_hours
      (tenant_id, branch_id, weekday, opens_at, closes_at)
      SELECT ${w.tenant}, ${w.branchQ1}, day, '00:00', '23:00'
      FROM generate_series(1, 7) AS day ON CONFLICT DO NOTHING`);
    await w.rows(sql`UPDATE tenants SET settings = jsonb_set(
      COALESCE(settings, '{}'::jsonb), '{booking}',
      COALESCE(settings->'booking', '{}'::jsonb) || '{"publicEnabled":true,"consentTextVersion":"v1"}'::jsonb)`);
    await w.rows(
      sql`UPDATE campaigns SET link_origin = ${`http://${w.host}`} WHERE id = ${campaign.id}::uuid`,
    );
    h = await startHarness(w);
    registerHarness(w, h);
    await runSlot(w, campaign.id, at('10:00'));

    const [replying, quiet, booking] = await Promise.all([customer(), customer(), customer()]);
    await asOwnerTenant(w.tenant, (client) =>
      client.query('UPDATE customers SET created_at = $1::timestamptz WHERE id = ANY($2::uuid[])', [
        iso(at('09:00')),
        [replying, quiet, booking],
      ]),
    );
    await runSlot(w, campaign.id, at('11:00'));
    expect(texts(h)).toHaveLength(3);

    await receiveReply(replying);

    const stepOne = h.commands.find(
      ({ command }) => command.threadId === `thread-${booking}`,
    )?.command;
    const token =
      stepOne?.content.type === 'text'
        ? stepOne.content.text.match(/\/dat-lich\/([A-Za-z0-9_-]{43})/)?.[1]
        : undefined;
    expect(token).toBeDefined();
    bookingApp = await createApp(config, createLogger('silent'), [], {
      tenantResolver: { resolve: async () => w.tenant },
    });
    const app = bookingApp;
    await app.listen(0, '127.0.0.1');
    try {
      const port = (app.getHttpServer().address() as AddressInfo).port;
      const startsAt = iso(at('10:00', 1));
      const postBooking = (route: string, body: unknown, key: string) =>
        send(port, 'POST', `${w.host}:${port}`, `/public/booking/${token}/${route}`, {
          body: JSON.stringify(body),
          headers: { 'idempotency-key': key },
        });
      const hold = await postBooking(
        'hold',
        { serviceId: bookingService, startsAt },
        's7-20b-hold',
      );
      expect(hold.status, hold.text).toBe(200);
      const requested = await postBooking(
        'requests',
        {
          serviceId: bookingService,
          consent: true,
          consentTextVersion: 'v1',
          contactPhone: '+84912340001',
        },
        's7-20b-request',
      );
      expect(requested.status, requested.text).toBe(201);
    } finally {
      // The outer cleanup closes this listener after the harness and before the world DB.
    }

    // The scripted clock runs ahead of wall time, so move the booking after the enrollment.
    await asOwnerTenant(w.tenant, (client) =>
      client.query(
        'UPDATE appointments SET created_at = $1::timestamptz WHERE customer_id = $2::uuid',
        [iso(at('12:00')), booking],
      ),
    );
    // Step delays are relative to the previous step, so walk each day after the due time.
    // Steps sit 3 and 5 days apart so the 2-per-7-days cap never skips step three.
    // Step two is due on day 3 and step three on day 8; each needs a feeding and a dispatch slot.
    for (const [day, hm] of [
      [3, '12:00'],
      [3, '13:00'],
      [8, '12:00'],
      [8, '13:00'],
    ] as const)
      await runSlot(w, campaign.id, at(hm, day));
    const rows = await recipient(campaign.id);
    expect(
      await w.rows(sql`SELECT status, stop_reason AS reason FROM campaign_enrollments
        WHERE campaign_id = ${campaign.id}::uuid AND customer_id = ${replying}::uuid`),
    ).toEqual([{ status: 'stopped', reason: 'replied' }]);
    expect(
      h.commands.filter(({ command }) => command.threadId === `thread-${replying}`),
    ).toHaveLength(1);
    // The booked customer keeps step one and the booking acknowledgement, never steps two or three.
    const bookingTexts = h.commands
      .filter(({ command }) => command.threadId === `thread-${booking}`)
      .map(({ command }) => (command.content.type === 'text' ? command.content.text : ''));
    expect(bookingTexts.filter((text) => text.includes('step-one'))).toHaveLength(1);
    expect(bookingTexts.filter((text) => /step-(two|three)/.test(text))).toHaveLength(0);
    expect(rows.filter((r) => r.customer === quiet && r.status === 'sent')).toHaveLength(3);
    expect(rows.filter((r) => r.customer === booking && r.reason === 'booked')).not.toHaveLength(0);
    expect(
      texts(h).filter((text) => text.includes('step-two') || text.includes('step-three')),
    ).toHaveLength(2);
    expect(texts(h)).toHaveLength(6);
  },
  LONG * 2,
);

it(
  'F5 reactivation feeds one thousand eligible customers without exceeding waiting capacity or daily quota',
  async () => {
    const campaign = await createContinuous(w, {
      kind: 'reactivation',
      trigger: { type: 'reactivation', inactiveDays: 60 },
      steps: [{ delayDays: 0, template: canary('reactivation') }],
    });
    const customers = Array.from({ length: 1000 }, () => uuidv7());
    await w.rows(sql`WITH people AS (
      INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name)
      SELECT id, ${w.tenant}, ${w.branchQ1}, 'manual', ${canary('reactivation-customer')}
      FROM unnest(${sql.param(customers)}::uuid[]) AS ids(id) RETURNING id
    ) INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
      thread_type, thread_id, status, status_at, last_message_at)
    SELECT gen_random_uuid(), ${w.tenant}, ${w.branchQ1}, ${w.account}, id, 'user',
      'thr-' || id::text, 'done', now() - interval '61 days', now() - interval '61 days'
    FROM people`);
    const serviceId = await service();
    await asOwnerTenant(w.tenant, (client) =>
      client.query(
        `WITH completed AS (
          INSERT INTO appointments
            (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at,
             blocked_until, status, source, created_by)
          SELECT gen_random_uuid(), $1::uuid, id, $2::uuid, $3::uuid, $4::uuid,
            now() - interval '61 days', now() - interval '61 days' + interval '1 hour',
            now() - interval '61 days' + interval '1 hour', 'completed', 'staff', $4::uuid
          FROM customers WHERE id = ANY($5::uuid[])
          RETURNING id, tenant_id
        ) INSERT INTO appointment_status_history
          (id, tenant_id, appointment_id, from_status, to_status, actor_kind, created_at)
        SELECT gen_random_uuid(), tenant_id, id, 'in_progress', 'completed', 'system',
          now() - interval '61 days' FROM completed`,
        [w.tenant, w.branchQ1, serviceId, w.owner.userId, customers],
      ),
    );
    await w.rows(sql`UPDATE campaigns SET starts_at = ${iso(at('10:00') - DAY)}::timestamptz
      WHERE id = ${campaign.id}::uuid`);
    h = await startHarness(w);
    registerHarness(w, h);
    const expected = [3, 6, 9, 12, 15, 18, 21, 24, 25, 25];
    for (const [index, hour] of Array.from({ length: 10 }, (_, i) => i).entries()) {
      await runSlot(w, campaign.id, at(`${String(10 + hour).padStart(2, '0')}:00`));
      expect(h.commands).toHaveLength(expected[index]!);
      expect(h.maxWaiting).toBeLessThanOrEqual(20);
    }
    expect((await recipient(campaign.id)).filter((r) => r.status === 'sent')).toHaveLength(25);
    expect(
      (await recipient(campaign.id)).filter((r) => r.status === 'queued' && r.messageId === null),
    ).toEqual([]);
    expect(await runSlot(w, campaign.id, at('20:00'))).toEqual([]);
    await runSlot(w, campaign.id, at('10:00', 1));
    expect(h.commands.length).toBeGreaterThan(25);
  },
  LONG * 4,
);

it(
  'F6 applies the weekly cap across a broadcast and a three-step drip, then sends after the cap expires',
  async () => {
    const drip = await createContinuous(w, {
      kind: 'drip',
      trigger: { type: 'new_customer', delayMinutes: 60 },
      steps: [
        { delayDays: 0, template: canary('drip-one') },
        { delayDays: 1, template: canary('drip-two') },
        { delayDays: 6, template: canary('drip-three') },
      ],
    });
    const customerId = await customer();
    await runCustomerCreated(customerId);
    const enrollment = (
      await w.rows<{ id: string }>(sql`SELECT id::text AS id
      FROM campaign_enrollments WHERE campaign_id = ${drip.id}::uuid`)
    )[0]!.id;
    await shiftSource(w, enrollment, { anchorAt: at('09:00', 1) });
    const broadcast = await w.approvedCampaign(`S7SWEEP-broadcast-${uuidv7()}`);
    h = await startHarness(w);
    registerHarness(w, h);
    await runSlot(w, broadcast.id, at('10:00'));
    expect(h.commands).toHaveLength(1);
    await runSlot(w, drip.id, at('10:00', 1));
    expect(h.commands).toHaveLength(2);
    await runSlot(w, drip.id, at('10:00', 2));
    expect(h.commands).toHaveLength(2);
    expect(await recipient(drip.id)).toContainEqual(
      expect.objectContaining({ step: 2, status: 'skipped', reason: 'frequency_cap' }),
    );
    await runSlot(w, drip.id, at('10:00', 8));
    await runSlot(w, drip.id, at('10:00', 8));
    expect(h.commands).toHaveLength(3);
    expect(await recipient(drip.id)).toContainEqual(
      expect.objectContaining({ customer: customerId, step: 3, status: 'sent' }),
    );
  },
  LONG * 2,
);
