// S7-20b: continuous campaign stop and resume flows. FakeChannel is the only outbound boundary.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { tenantSuspendedSubscription } from '../../src/modules/auth/tenant-suspension.consumer.js';
import { customerCreatedSubscription } from '../../src/modules/campaign/campaign-trigger.consumer.js';
import { withCampaignTenantStop } from '../../src/modules/campaign/campaign-stop.consumer.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import {
  at,
  buildCampaignE2eWorld,
  startHarness,
  stopHarness,
  type CampaignE2eHarness,
  type CampaignE2eWorld,
} from '../support/campaign-e2e-world.js';
import {
  createContinuous,
  registerHarness,
  runSlot,
  shiftSource,
  texts,
} from '../support/campaign-e2e-continuous.js';

const LONG = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const alphabeticDigits = (value: string) =>
  value.replace(/[0-9]/g, (digit) => String.fromCharCode(97 + Number(digit)));
const canary = (label: string) =>
  `S7SWEEP-${alphabeticDigits(label)}-${alphabeticDigits(uuidv7())}`;

let w: CampaignE2eWorld;
let h: CampaignE2eHarness | undefined;
const worlds: CampaignE2eWorld[] = [];
const harnesses: CampaignE2eHarness[] = [];

beforeEach(async () => {
  w = await buildCampaignE2eWorld();
  worlds.push(w);
}, LONG);

afterEach(async () => {
  for (const current of harnesses.splice(0).reverse()) await stopHarness(current);
  h = undefined;
  for (const world of worlds.splice(0).reverse()) await world.close();
}, LONG);

async function harness(world = w) {
  const current = await startHarness(world);
  registerHarness(world, current);
  harnesses.push(current);
  h = current;
  return current;
}

const state = (id: string) =>
  w.rows<{ status: string; reason: string | null; version: number }>(sql`
    SELECT status, pause_reason AS reason, version FROM campaigns WHERE id = ${id}::uuid`);

const rows = (id: string) =>
  w.rows<{ status: string; reason: string | null; message: string | null }>(sql`
    SELECT status, reason_code AS reason, message_id::text AS message
    FROM campaign_recipients WHERE campaign_id = ${id}::uuid ORDER BY id`);

async function stopHistory(id: string, reason: string) {
  expect(await state(id)).toContainEqual(
    expect.objectContaining({ status: 'auto_paused', reason }),
  );
  expect(
    await w.rows(sql`SELECT from_status AS "from", to_status AS "to", reason_code AS reason
    FROM campaign_status_history WHERE campaign_id = ${id}::uuid AND to_status = 'auto_paused'`),
  ).toContainEqual({ from: 'running', to: 'auto_paused', reason });
  expect(
    await w.rows(sql`SELECT actor_kind AS actor, after FROM audit_logs
    WHERE object_id = ${id}::uuid AND action = 'campaign.stopped'`),
  ).toContainEqual({ actor: 'system', after: { reason } });
  expect(
    await w.rows(sql`SELECT payload->>'reasonCode' AS reason FROM outbox_events
    WHERE event_type = 'campaign.status_changed' AND payload->>'campaignId' = ${id}
      AND payload->>'to' = 'auto_paused'`),
  ).toContainEqual({ reason });
}

it(
  'S1 manual pause fences queued sends within five seconds and resume rechecks the rules',
  async () => {
    const customers = await w.addCustomers('eligible', 10);
    const campaign = await w.approvedCampaign(`S7SWEEP-manual-pause-${uuidv7()}`);
    h = await harness();
    await w.dispatch(campaign.id);
    await h.relay();
    expect((await h.waitingJobs()).length).toBeGreaterThan(0);
    const t0 = Date.now();
    const paused = await w.call(w.owner, 'POST', `/campaigns/${campaign.id}/pause`, {
      version: (await state(campaign.id))[0]!.version,
    });
    expect(paused.status, paused.text).toBe(200);
    await h.drain();
    expect(Date.now() - t0).toBeLessThanOrEqual(5_000);
    expect(h.commands).toEqual([]);
    await w.rows(sql`UPDATE campaigns SET starts_at = clock_timestamp() - interval '1 minute'
      WHERE id = ${campaign.id}::uuid`);
    const current = await state(campaign.id);
    const resumed = await w.call(w.owner, 'POST', `/campaigns/${campaign.id}/resume`, {
      version: current[0]!.version,
    });
    expect(resumed.status, resumed.text).toBe(200);
    expect(customers).toHaveLength(10);
    expect(await state(campaign.id)).toContainEqual(expect.objectContaining({ status: 'running' }));
  },
  LONG,
);

it(
  'S2 completes exactly at endsAt and skips due and already queued recipients afterwards',
  async () => {
    const campaign = await createContinuous(w, {
      kind: 'event',
      trigger: { type: 'new_customer', delayMinutes: 60 },
      steps: [{ delayDays: 0, template: canary('end-date') }],
      endsAtDays: 2,
    });
    await w.rows(sql`UPDATE campaigns SET ends_at = ${iso(at('10:00', 2))}::timestamptz
      WHERE id = ${campaign.id}::uuid`);
    const created = await w.call(w.owner, 'POST', '/customers', {
      fullName: canary('end-date-customer'),
    });
    expect(created.status, created.text).toBe(201);
    const customerId = JSON.parse(created.text).id as string;
    // S15-06e: POST /customers stores no primary branch (ADR 0003 M19); new_customer still reads it
    // until S15-08, so the fixture places the customer at the campaign's branch.
    await w.rows(
      sql`UPDATE customers SET primary_branch_id = ${w.branchQ1}::uuid WHERE id = ${customerId}::uuid`,
    );
    await w.rows(sql`INSERT INTO conversations
      (id, tenant_id, branch_id, channel_account_id, customer_id, thread_type, thread_id,
       status, status_at, last_message_at)
      VALUES (gen_random_uuid(), ${w.tenant}, ${w.branchQ1}, ${w.account}, ${customerId}, 'user',
        ${`thread-${customerId}`}, 'done', now() - interval '3 days', now() - interval '3 days')`);
    const events = await w.rows<{ id: string; payload: unknown }>(sql`SELECT id::text AS id, payload
      FROM outbox_events WHERE event_type = 'customer.created' AND payload->>'customerId' = ${customerId}`);
    await customerCreatedSubscription.handle({
      tenantId: w.tenant,
      eventId: events[0]!.id,
      data: customerCreatedSubscription.schema.parse(events[0]!.payload),
    });
    const enrollment = (
      await w.rows<{ id: string }>(sql`SELECT id::text AS id
      FROM campaign_enrollments WHERE campaign_id = ${campaign.id}::uuid`)
    )[0]!.id;
    await shiftSource(w, enrollment, { anchorAt: at('09:00', 2) });
    h = await harness();
    expect(await runSlot(w, campaign.id, at('10:00', 2) - 1)).toEqual([]);
    expect(await state(campaign.id)).toContainEqual(expect.objectContaining({ status: 'running' }));
    await runSlot(w, campaign.id, at('10:00', 2));
    expect(await state(campaign.id)).toContainEqual(
      expect.objectContaining({ status: 'completed' }),
    );
    expect(await rows(campaign.id)).toMatchObject([
      { status: 'skipped', reason: 'campaign_ended', message: null },
    ]);
    expect(texts(h)).toEqual([]);
    expect(
      await w.rows(sql`SELECT status, stop_reason AS reason FROM campaign_enrollments
      WHERE campaign_id = ${campaign.id}::uuid AND status = 'stopped'`),
    ).toEqual([{ status: 'stopped', reason: 'campaign_ended' }]);
  },
  LONG,
);

it(
  'S3 auto-pauses at more than ten percent failures once, returns waiting jobs to pending, and resume rechecks',
  async () => {
    const campaign = await createContinuous(w, {
      kind: 'event',
      trigger: { type: 'new_customer', delayMinutes: 60 },
      steps: [{ delayDays: 0, template: canary('error-rate') }],
    });
    for (let i = 0; i < 30; i += 1) {
      const customer = await w.call(w.owner, 'POST', '/customers', {
        fullName: canary('error-customer'),
      });
      expect(customer.status, customer.text).toBe(201);
      const id = JSON.parse(customer.text).id as string;
      // S15-06e: POST /customers stores no primary branch (ADR 0003 M19); new_customer still reads it
      // until S15-08, so the fixture places the customer at the campaign's branch.
      await w.rows(
        sql`UPDATE customers SET primary_branch_id = ${w.branchQ1}::uuid WHERE id = ${id}::uuid`,
      );
      await w.rows(sql`INSERT INTO conversations
        (id, tenant_id, branch_id, channel_account_id, customer_id, thread_type, thread_id,
         status, status_at, last_message_at)
        VALUES (gen_random_uuid(), ${w.tenant}, ${w.branchQ1}, ${w.account}, ${id}, 'user',
          ${`thread-${id}`}, 'done', now() - interval '3 days', now() - interval '3 days')`);
      const events = await w.rows<{
        id: string;
        payload: unknown;
      }>(sql`SELECT id::text AS id, payload
        FROM outbox_events WHERE event_type = 'customer.created' AND payload->>'customerId' = ${id}`);
      await customerCreatedSubscription.handle({
        tenantId: w.tenant,
        eventId: events[0]!.id,
        data: customerCreatedSubscription.schema.parse(events[0]!.payload),
      });
    }
    const enrollmentIds = (
      await w.rows<{ id: string }>(sql`SELECT id::text AS id FROM campaign_enrollments
        WHERE campaign_id = ${campaign.id}::uuid`)
    ).map((row) => row.id);
    for (const enrollmentId of enrollmentIds)
      await shiftSource(w, enrollmentId, { anchorAt: at('09:00') });
    h = await harness();
    h.gatewayFailing(3);
    for (const hour of ['10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00']) {
      await runSlot(w, campaign.id, at(hour));
      if ((await state(campaign.id))[0]?.status === 'auto_paused') break;
    }
    await stopHistory(campaign.id, 'error_rate');
    expect((await rows(campaign.id)).filter((row) => row.status === 'pending')).not.toHaveLength(0);
    const late = h.commands.length;
    h.gatewayFailing(1);
    await h.drain();
    expect(h.commands).toHaveLength(late);
    const paused = await state(campaign.id);
    const resumed = await w.call(w.owner, 'POST', `/campaigns/${campaign.id}/resume`, {
      version: paused[0]!.version,
    });
    expect(resumed.status, resumed.text).toBe(200);
    expect(await state(campaign.id)).toContainEqual(expect.objectContaining({ status: 'running' }));
  },
  LONG * 2,
);

it(
  'S4 channel down pauses Q1 campaigns, leaves Q3 sending, and reconnect does not resume Q1',
  async () => {
    await w.addCustomers('eligible', 2);
    const q1 = await w.approvedCampaign(`S7SWEEP-Q1-${uuidv7()}`);
    const q3 = uuidv7();
    const q3Customers = await w.addCustomers('otherAccount', 2);
    await w.rows(sql`UPDATE customers SET primary_branch_id = ${w.branchQ3}::uuid
      WHERE id = ANY(${sql.param(q3Customers.map((customer) => customer.id))}::uuid[])`);
    const segment = await w.call(w.owner, 'POST', '/segments', {
      name: canary('q3-segment'),
      branchId: w.branchQ3,
      filterVersion: 1,
      filter: {},
    });
    expect(segment.status, segment.text).toBe(201);
    const segmentId = (JSON.parse(segment.text) as { id: string }).id;
    await w.rows(sql`INSERT INTO campaigns
      (id, tenant_id, branch_id, channel_account_id, kind, name, status, template, starts_at,
       ends_at, created_by, segment_id, filter_snapshot, filter_version, rules_snapshot,
       approved_by, approved_at)
      VALUES (${q3}, ${w.tenant}, ${w.branchQ3}, ${w.accountQ3}, 'broadcast', ${canary('Q3')},
        'running', ${canary('Q3-template')}, ${iso(at('09:00'))}::timestamptz,
        NULL, ${w.owner.userId}, ${segmentId}, '{}'::jsonb, 1,
        '{"sendWindowStart":"08:00","sendWindowEnd":"20:00","maxPerCustomer7d":2,"autoPauseErrorPct":10}'::jsonb,
        ${w.owner.userId}, now())`);
    for (const q3Customer of q3Customers)
      await w.rows(sql`INSERT INTO campaign_recipients
        (id, tenant_id, campaign_id, channel_account_id, customer_id, conversation_id, status, queued_at)
        VALUES (${uuidv7()}, ${w.tenant}, ${q3}, ${w.accountQ3}, ${q3Customer.id},
          (SELECT id FROM conversations WHERE customer_id = ${q3Customer.id}::uuid LIMIT 1),
          'pending', NULL)`);
    h = await harness();
    const q3h = await h.startSecondWorker(w.accountQ3);
    await w.dispatch(q1.id);
    await h.drain(1);
    expect(h.commands.length).toBeGreaterThan(0);
    await w.dispatch(q3);
    await q3h.drain(1);
    const q3Before = h.otherCommands.length;
    const q1Before = h.commands.length;
    await h.emitChannelDown(w.account);
    expect(await state(q1.id)).toContainEqual(
      expect.objectContaining({ status: 'auto_paused', reason: 'channel_down' }),
    );
    await w.rows(
      sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${w.account}::uuid`,
    );
    await runSlot(w, q1.id, at('11:00'));
    expect(h.commands).toHaveLength(q1Before);
    expect(await state(q1.id)).toContainEqual(
      expect.objectContaining({ status: 'auto_paused', reason: 'channel_down' }),
    );
    await w.dispatch(q3);
    await q3h.drain();
    expect(h.otherCommands.length).toBeGreaterThan(q3Before);
  },
  LONG * 2,
);

it(
  'S5 tenant suspension stops this tenant without losing recipients or inbound messages while another tenant sends',
  async () => {
    await w.addCustomers('eligible', 10);
    const foreign = await buildCampaignE2eWorld();
    worlds.push(foreign);
    await foreign.addCustomers('eligible', 10);
    const campaign = await w.approvedCampaign(`S7SWEEP-suspend-${uuidv7()}`);
    const foreignCampaign = await foreign.approvedCampaign(`S7SWEEP-foreign-${uuidv7()}`);
    const current = await harness();
    const fh = await harness(foreign);
    await w.dispatch(campaign.id);
    await current.drain(1);
    await foreign.dispatch(foreignCampaign.id);
    await fh.drain(1);
    const before = await w.rows<{ status: string; customer: string }>(sql`SELECT status,
        customer_id::text AS customer FROM campaign_recipients
      WHERE campaign_id = ${campaign.id}::uuid`);
    await asOwnerTenant(w.tenant, (client) =>
      client.query(
        `UPDATE tenants SET status = 'suspended', session_cutoff_at = COALESCE(session_cutoff_at, now()) WHERE id = $1`,
        [w.tenant],
      ),
    );
    const changedAt = new Date().toISOString();
    const stopped = withCampaignTenantStop(tenantSuspendedSubscription);
    await stopped.handle({
      eventId: uuidv7(),
      tenantId: w.tenant,
      data: {
        tenantId: w.tenant,
        status: 'suspended',
        sessionCutoffAt: changedAt,
        changedAt,
      },
    });
    expect(await state(campaign.id)).toContainEqual(
      expect.objectContaining({ status: 'auto_paused', reason: 'tenant_suspended' }),
    );
    await current.drain();
    const after = await w.rows<{ status: string; customer: string }>(sql`SELECT status,
        customer_id::text AS customer FROM campaign_recipients
      WHERE campaign_id = ${campaign.id}::uuid`);
    expect(after).toHaveLength(before.length);
    expect(after.map((row) => row.customer).sort()).toEqual(
      before.map((row) => row.customer).sort(),
    );
    expect(after.filter((row) => row.status === 'queued')).toEqual([]);

    const currentCustomer = (await w.addCustomers('eligible', 1))[0]!;
    await current.receiveStop(currentCustomer);
    expect(
      await w.rows(sql`SELECT origin, text FROM messages
      WHERE conversation_id = ${currentCustomer.conversation}::uuid`),
    ).toContainEqual({
      origin: 'customer',
      text: 'dừng',
    });
    await fh.drain();
    expect(fh.commands.length).toBeGreaterThan(0);
    expect(
      await foreign.rows(sql`SELECT status FROM campaigns WHERE id = ${foreignCampaign.id}::uuid`),
    ).toEqual([{ status: 'running' }]);
  },
  LONG * 2,
);
