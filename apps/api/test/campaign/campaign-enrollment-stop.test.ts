// S7-10b: continuous campaign enrollments are stopped lazily at feed and send.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { prepareCampaignSend } from '../../src/modules/campaign/campaign-send.repository.js';
import { evaluateEnrollmentStop } from '../../src/modules/campaign/campaign-enrollment-stop.repository.js';
import { createMessageReceivedReplySubscription } from '../../src/modules/campaign/campaign-reply.consumer.js';
import { feedStepOne } from '../../src/modules/campaign/campaign-step-feed.repository.js';
import { queueCampaignMessage } from '../../src/modules/chat/send/outbound.repository.js';
import { applyMerge } from '../../src/modules/customer/customer-merge.repository.js';
import { applyOptOutChange } from '../../src/modules/customer/opt-out-write.repository.js';
import { withTenant } from '../../src/platform/db/index.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

const DAY = 86_400_000;
const LOCAL_DAY = new Date(Date.now() + 7 * 3_600_000 + DAY).toISOString().slice(0, 10);
const NOW = Date.parse(`${LOCAL_DAY}T10:00:00+07:00`);
const iso = (ms: number) => new Date(ms).toISOString();
const RULES = {
  sendWindowStart: '08:00',
  sendWindowEnd: '20:00',
  maxPerCustomer7d: 2,
  autoPauseErrorPct: 10,
};
const TRIGGERS = [
  'appointment_completed',
  'new_customer',
  'birthday',
  'reactivation',
  'segment_entry',
] as const;
type Trigger = (typeof TRIGGERS)[number];
type Path = 'feed' | 'send';

let w: Awaited<ReturnType<typeof transitionWorld>>;
const audit = new AuditWriter();
const replySubscription = createMessageReceivedReplySubscription();
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});

async function campaign(
  trigger: Trigger = 'new_customer',
  options: { filter?: unknown; version?: number } = {},
) {
  const id = uuidv7();
  const kind = trigger === 'reactivation' ? 'reactivation' : 'drip';
  const segment = trigger === 'segment_entry' ? w.segA : null;
  const filter =
    options.filter === undefined
      ? trigger === 'segment_entry'
        ? { tiers: ['vip'] }
        : {}
      : options.filter;
  const steps =
    kind === 'reactivation'
      ? [{ delayDays: 0, template: 'First step' }]
      : [
          { delayDays: 0, template: 'First step' },
          { delayDays: 0, template: 'Second step' },
        ];
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name, status,
       template, trigger, steps, segment_id, starts_at, ends_at, created_by, filter_snapshot,
       filter_version, rules_snapshot, approved_by, approved_at)
      VALUES ($1, $2, $3, $4, $5, $6, 'running', NULL, $7::jsonb, $8::jsonb, $9,
        $10::timestamptz, $11::timestamptz, $12, $13::jsonb, $14, $15::jsonb, $12, $10::timestamptz)`,
    [
      id,
      w.tenant,
      w.A,
      w.accA,
      kind,
      `Enrollment stop ${id}`,
      JSON.stringify({ type: trigger, delayMinutes: 0 }),
      JSON.stringify(steps),
      segment,
      iso(NOW - DAY),
      iso(NOW + 100 * DAY),
      w.actors.owner.userId,
      filter === null ? null : JSON.stringify(filter),
      filter === null ? null : (options.version ?? 1),
      JSON.stringify(RULES),
    ],
  );
  return id;
}

async function customer(options: { tier?: string; tenant?: string; branch?: string } = {}) {
  const tenant = options.tenant ?? w.tenant;
  const foreignAccount =
    tenant === w.tenant
      ? null
      : await withTenant(tenant, async (tx) => {
          const result = await tx.execute<{ branch: string; account: string }>(sql`
          SELECT branch_id::text AS branch, id::text AS account
          FROM channel_accounts ORDER BY id LIMIT 1`);
          return result.rows[0]!;
        });
  const branch = options.branch ?? (tenant === w.tenant ? w.A : foreignAccount!.branch);
  const account = tenant === w.tenant ? w.accA : foreignAccount!.account;
  const person = uuidv7();
  const conversation = uuidv7();
  await withTenant(tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, tier,
      created_at, full_name) VALUES (${person}, ${tenant}, 'manual',
      ${options.tier ?? 'new'}, ${iso(NOW - 3 * DAY)}::timestamptz, 'Stop test customer')`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
      customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_id)
      VALUES (${conversation}, ${tenant}, ${branch}, ${account}, ${person}, 'user',
        ${`stop-${conversation}`}, 'done', ${iso(NOW - DAY)}::timestamptz,
        ${iso(NOW - DAY)}::timestamptz, ${uuidv7()})`);
  });
  return { id: person, conversation, tenant, branch, account };
}

async function enrollment(
  campaignId: string,
  person: Awaited<ReturnType<typeof customer>>,
  options: {
    trigger?: Trigger;
    createdAt?: number;
    status?: 'active' | 'excluded' | 'stopped';
    stopReason?: string;
    sourceKey?: string;
  } = {},
) {
  const trigger = options.trigger ?? 'new_customer';
  const enrollmentId = uuidv7();
  const firstId = uuidv7();
  const nextId = uuidv7();
  const sentMessageId = uuidv7();
  const createdAt = options.createdAt ?? NOW - DAY;
  const appointmentId = trigger === 'appointment_completed' ? uuidv7() : null;
  if (appointmentId !== null) await appointment(person, { id: appointmentId, status: 'completed' });
  const sourceKey = options.sourceKey ?? (trigger === 'birthday' ? 'birthday:2026' : 'customer');
  await w.exec(
    `INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id, source_key,
       trigger_type, appointment_id, anchor_at, status, stop_reason, current_step, created_at, ended_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9,
        CASE WHEN $9 = 'excluded' THEN 'baseline' ELSE $10 END, 2, $8::timestamptz,
        CASE WHEN $9 <> 'active' THEN $8::timestamptz END)`,
    [
      enrollmentId,
      person.tenant,
      campaignId,
      person.id,
      sourceKey,
      trigger,
      appointmentId,
      iso(createdAt),
      options.status ?? 'active',
      options.stopReason ?? null,
    ],
  );
  await w.exec(
    `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id,
       customer_id, conversation_id, status, enrollment_id, step_no, due_at, queued_at,
       decided_at, message_id, message_sent_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'sent', $7, 1, $8::timestamptz, $8::timestamptz,
       $8::timestamptz, $9, $8::timestamptz)`,
    [
      firstId,
      person.tenant,
      campaignId,
      person.account,
      person.id,
      person.conversation,
      enrollmentId,
      iso(NOW - 60_000),
      sentMessageId,
    ],
  );
  await w.exec(
    `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id,
       customer_id, conversation_id, status, enrollment_id, step_no, due_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, 2, $8::timestamptz)`,
    [
      nextId,
      person.tenant,
      campaignId,
      person.account,
      person.id,
      person.conversation,
      enrollmentId,
      iso(NOW),
    ],
  );
  return {
    id: enrollmentId,
    campaignId,
    firstId,
    nextId,
    sentMessageId,
    appointmentId,
    createdAt,
    person,
  };
}

async function appointment(
  person: Awaited<ReturnType<typeof customer>>,
  options: {
    id?: string;
    campaignId?: string | null;
    linkCustomer?: string;
    customer?: string;
    createdAt?: number;
    status?: string;
  } = {},
) {
  const id = options.id ?? uuidv7();
  const service = uuidv7();
  const performer = person.tenant === w.tenant ? w.actors.sa.userId : w.actors.foreign.userId;
  await withTenant(person.tenant, (tx) =>
    tx.execute(sql`INSERT INTO services
    (id, tenant_id, name, duration_minutes) VALUES (${service}, ${person.tenant},
      ${`Enrollment stop service ${service}`}, 60)`),
  );
  await withTenant(person.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${person.tenant}, ${person.branch}, ${service}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${person.tenant}, ${person.branch}, ${performer}) ON CONFLICT DO NOTHING`);
  });
  if (options.campaignId !== undefined && options.campaignId !== null) {
    await w.exec(
      `INSERT INTO booking_links (id, tenant_id, customer_id, branch_id, conversation_id,
         purpose, token_digest, expires_at, created_by, campaign_id)
       VALUES ($1, $2, $3, $4, $5, 'booking', sha256(convert_to(random()::text, 'UTF8')),
         clock_timestamp() + interval '6 days', $6, $7)`,
      [
        uuidv7(),
        person.tenant,
        options.linkCustomer ?? person.id,
        person.branch,
        person.conversation,
        performer,
        options.campaignId,
      ],
    );
    const linkId = (
      await w.rows<{ id: string }>(sql`SELECT id::text AS id FROM booking_links
      WHERE campaign_id = ${options.campaignId}::uuid ORDER BY created_at DESC, id DESC LIMIT 1`)
    )[0]!.id;
    await w.exec(
      `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
         performer_user_id, starts_at, ends_at, blocked_until, status, source, booking_link_id,
         consent_text_version, consented_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, $8::timestamptz,
         $9, 'booking_link', $10, 'v1', $11::timestamptz, $12::timestamptz)`,
      [
        id,
        person.tenant,
        options.customer ?? person.id,
        person.branch,
        service,
        performer,
        iso(NOW + DAY),
        iso(NOW + DAY + 3_600_000),
        options.status ?? 'pending',
        linkId,
        iso(NOW),
        iso(options.createdAt ?? NOW),
      ],
    );
  } else {
    await w.exec(
      `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
         performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, $8::timestamptz,
         $9, 'staff', $10, $11::timestamptz)`,
      [
        id,
        person.tenant,
        options.customer ?? person.id,
        person.branch,
        service,
        performer,
        iso(NOW + DAY),
        iso(NOW + DAY + 3_600_000),
        options.status ?? 'cancelled',
        performer,
        iso(options.createdAt ?? NOW),
      ],
    );
  }
  return id;
}

async function inbound(
  person: Awaited<ReturnType<typeof customer>>,
  at: number,
  options: { recalled?: boolean; direction?: 'inbound' | 'outbound' } = {},
) {
  const id = uuidv7();
  await w.exec(
    `INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id,
       direction, origin, msg_type, content_kind, text, zalo_msg_id, external_message_id,
       send_status, sent_by_user_id, received_at, recalled_at)
     VALUES ($1, $2, $3::timestamptz, $4, $5, $6, $7, 'webchat', 'text', 'reply',
       CASE WHEN $6 = 'inbound' THEN $8::text END, CASE WHEN $6 = 'outbound' THEN $8::uuid END,
       CASE WHEN $6 = 'outbound' THEN 'sent' END, CASE WHEN $6 = 'outbound' THEN $10::uuid END,
       $3::timestamptz, CASE WHEN $9 THEN $3::timestamptz END)`,
    [
      id,
      person.tenant,
      iso(at),
      person.conversation,
      person.account,
      options.direction ?? 'inbound',
      options.direction === 'outbound' ? 'staff' : 'customer',
      uuidv7(),
      options.recalled ?? false,
      w.actors.owner.userId,
    ],
  );
  return id;
}

async function states(row: Awaited<ReturnType<typeof enrollment>>) {
  return {
    enrollment: (
      await w.rows<{ status: string; reason: string | null }>(sql`
      SELECT status, stop_reason AS reason FROM campaign_enrollments WHERE id = ${row.id}::uuid`)
    )[0],
    recipients: await w.rows<{
      id: string;
      status: string;
      reason: string | null;
      message: string | null;
    }>(sql`
      SELECT id::text AS id, status, reason_code AS reason, message_id::text AS message
      FROM campaign_recipients
      WHERE campaign_id = ${row.campaignId}::uuid AND enrollment_id = ${row.id}::uuid
      ORDER BY step_no`),
    messages: await w.rows<{ id: string }>(sql`SELECT id::text AS id FROM messages
      WHERE conversation_id = ${row.person.conversation}::uuid AND origin = 'campaign'`),
  };
}

async function optOut(person: Awaited<ReturnType<typeof customer>>) {
  await withTenant(person.tenant, (tx) =>
    applyOptOutChange(tx, audit, person.id, {
      action: 'opted_out',
      source: 'staff',
      reasonCode: 'customer_request',
      actorUserId: w.actors.owner.userId,
    }),
  );
}

async function merge(keptId: string, mergedId: string) {
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`SELECT id FROM customers WHERE id IN (${keptId}::uuid, ${mergedId}::uuid)
      ORDER BY id FOR UPDATE`);
    await applyMerge(tx, {
      keptId,
      mergedId,
      actor: { kind: 'user', userId: w.actors.owner.userId },
    });
  });
}

async function assertStop(
  path: Path,
  row: Awaited<ReturnType<typeof enrollment>>,
  reason: string,
  now = NOW,
) {
  if (path === 'send')
    await w.exec(
      `UPDATE campaign_recipients SET status = 'queued', queued_at = $2::timestamptz
    WHERE id = $1::uuid`,
      [row.nextId, iso(NOW)],
    );
  const result =
    path === 'feed'
      ? await withTenant(w.tenant, (tx) =>
          feedStepOne(tx, {
            campaignId: row.campaignId,
            recipientId: row.nextId,
            rules: RULES,
            now,
          }),
        )
      : await withTenant(w.tenant, (tx) =>
          prepareCampaignSend(tx, {
            recipientId: row.nextId,
            accountId: row.person.account,
            now,
            checkOnly: true,
          }),
        );
  if (path === 'feed') expect(result).toBe('skipped');
  else {
    if (typeof result !== 'object' || result === null || !('kind' in result))
      throw new Error('Expected campaign.send to return a result kind');
    expect(result.kind).toBe('dropped');
  }
  const snapshot = await states(row);
  expect(snapshot.enrollment).toEqual({ status: 'stopped', reason });
  expect(snapshot.recipients).toEqual([
    expect.objectContaining({ id: row.firstId, status: 'sent', reason: null }),
    expect.objectContaining({ id: row.nextId, status: 'skipped', reason, message: null }),
  ]);
  expect(snapshot.messages).toEqual([]);
}

async function assertStillActive(path: Path, row: Awaited<ReturnType<typeof enrollment>>) {
  if (path === 'feed')
    await withTenant(w.tenant, (tx) =>
      feedStepOne(tx, {
        campaignId: row.campaignId,
        recipientId: row.nextId,
        rules: RULES,
        now: NOW,
      }),
    );
  else {
    await w.exec(
      `UPDATE campaign_recipients SET status = 'queued', queued_at = $2::timestamptz WHERE id = $1`,
      [row.nextId, iso(NOW)],
    );
    await withTenant(w.tenant, (tx) =>
      prepareCampaignSend(tx, {
        recipientId: row.nextId,
        accountId: w.accA,
        now: NOW,
        checkOnly: true,
      }),
    );
  }
  expect((await states(row)).enrollment).toEqual({ status: 'active', reason: null });
}

async function processPath(path: Path, row: Awaited<ReturnType<typeof enrollment>>) {
  if (path === 'send') {
    await w.exec(
      `UPDATE campaign_recipients SET status = 'queued', queued_at = $2::timestamptz
    WHERE id = $1::uuid`,
      [row.nextId, iso(NOW)],
    );
    return withTenant(w.tenant, (tx) =>
      prepareCampaignSend(tx, {
        recipientId: row.nextId,
        accountId: row.person.account,
        now: NOW,
      }),
    );
  }
  const result = await withTenant(w.tenant, (tx) =>
    feedStepOne(tx, {
      campaignId: row.campaignId,
      recipientId: row.nextId,
      rules: RULES,
      now: NOW,
    }),
  );
  if (result !== 'queued') {
    const deferred = typeof result === 'object' && result !== null && 'defer' in result;
    if (!deferred && result !== 'full') return result;
    await w.exec(
      `UPDATE campaign_recipients SET status = 'queued', queued_at = $2::timestamptz
      WHERE id = $1::uuid`,
      [row.nextId, iso(NOW)],
    );
  }
  return withTenant(w.tenant, (tx) =>
    prepareCampaignSend(tx, {
      recipientId: row.nextId,
      accountId: row.person.account,
      now: NOW,
    }),
  );
}

it.each(
  TRIGGERS.flatMap((trigger) =>
    (['optout', 'reply'] as const).flatMap((condition) =>
      (['feed', 'send'] as const).map((path) => [trigger, condition, path] as const),
    ),
  ),
)('%s stops on %s at %s while preserving the sent step', async (trigger, condition, path) => {
  const campaignId = await campaign(trigger);
  const person = await customer();
  const row = await enrollment(campaignId, person, { trigger });
  if (condition === 'optout') await optOut(person);
  else await inbound(person, NOW + DAY * 30);
  await assertStop(
    path,
    row,
    condition === 'optout' ? 'opted_out' : 'replied',
    condition === 'reply' ? NOW + DAY * 30 : NOW,
  );
});

it.each([
  ['older reply', NOW - 60_001, false, 'inbound'],
  ['recalled reply', NOW + 1, true, 'inbound'],
  ['outbound message', NOW + 1, false, 'outbound'],
] as const)('%s does not stop an enrollment', async (_name, at, recalled, direction) => {
  for (const path of ['feed', 'send'] as const) {
    const c = await campaign();
    const person = await customer();
    const row = await enrollment(c, person);
    await inbound(person, at, { recalled, direction });
    if (path === 'feed')
      await withTenant(w.tenant, (tx) =>
        feedStepOne(tx, {
          campaignId: row.campaignId,
          recipientId: row.nextId,
          rules: RULES,
          now: NOW,
        }),
      );
    else {
      await w.exec(
        `UPDATE campaign_recipients SET status = 'queued', queued_at = $2::timestamptz WHERE id = $1`,
        [row.nextId, iso(NOW)],
      );
      await withTenant(w.tenant, (tx) =>
        prepareCampaignSend(tx, {
          recipientId: row.nextId,
          accountId: w.accA,
          now: NOW,
          checkOnly: true,
        }),
      );
    }
    expect((await states(row)).enrollment).toEqual({ status: 'active', reason: null });
  }
});

it.each([
  ['campaign link', 'campaign', NOW, true],
  ['staff booking', 'staff', NOW, false],
  ['other campaign link', 'other', NOW, false],
  ['booking before enrollment', 'campaign', NOW - 2 * DAY, false],
  ['other customer booking', 'other-customer', NOW, false],
] as const)(
  '%s is evaluated against the booking source and lineage',
  async (_name, source, createdAt, stops) => {
    for (const path of ['feed', 'send'] as const) {
      const c = await campaign();
      const person = await customer();
      const row = await enrollment(c, person);
      if (source === 'campaign') await appointment(person, { campaignId: c, createdAt });
      else if (source === 'other') {
        const other = await campaign();
        await appointment(person, { campaignId: other, createdAt });
      } else if (source === 'staff') await appointment(person, { createdAt });
      else {
        const another = await customer();
        await appointment(another, { campaignId: c, createdAt });
      }
      if (stops) await assertStop(path, row, 'booked');
      else {
        if (path === 'feed')
          await withTenant(w.tenant, (tx) =>
            feedStepOne(tx, {
              campaignId: row.campaignId,
              recipientId: row.nextId,
              rules: RULES,
              now: NOW,
            }),
          );
        else {
          await w.exec(
            `UPDATE campaign_recipients SET status = 'queued', queued_at = $2::timestamptz WHERE id = $1`,
            [row.nextId, iso(NOW)],
          );
          await withTenant(w.tenant, (tx) =>
            prepareCampaignSend(tx, {
              recipientId: row.nextId,
              accountId: w.accA,
              now: NOW,
              checkOnly: true,
            }),
          );
        }
        expect((await states(row)).enrollment).toEqual({ status: 'active', reason: null });
      }
    }
  },
);

it.each([
  ['left segment', { filter: { tiers: ['vip'] }, tier: 'new' }, 'left_segment'],
  ['still matches', { filter: { tiers: ['vip'] }, tier: 'vip' }, null],
  ['invalid snapshot', { filter: { invalid: true }, tier: 'new' }, null],
  ['no snapshot', { filter: null, tier: 'new' }, null],
] as const)('%s', async (_name, config, reason) => {
  for (const path of ['feed', 'send'] as const) {
    const trigger = config.filter === null ? 'new_customer' : 'segment_entry';
    const c = await campaign(trigger, { filter: config.filter });
    const person = await customer({ tier: config.tier });
    const row = await enrollment(c, person, { trigger });
    if (reason !== null) await assertStop(path, row, reason);
    else await assertStillActive(path, row);
  }
});

it('v2 snapshot: lists decide left_segment at feed and send', async () => {
  for (const path of ['feed', 'send'] as const) {
    const a = await customer({ tier: 'new' });
    const b = await customer({ tier: 'vip' });
    const c = await campaign('segment_entry', {
      filter: { tiers: ['vip'], includeCustomerIds: [a.id], excludeCustomerIds: [b.id] },
      version: 2,
    });
    const rowA = await enrollment(c, a, { trigger: 'segment_entry' });
    const rowB = await enrollment(c, b, { trigger: 'segment_entry' });
    await assertStillActive(path, rowA);
    await assertStop(path, rowB, 'left_segment');
  }
});

it.each(['feed', 'send'] as const)(
  'stops the merged-away owner and sends only the kept enrollment in either order at %s',
  async (path) => {
    for (const oldFirst of [true, false]) {
      const c = await campaign();
      const kept = await customer();
      const old = await customer();
      const e1 = await enrollment(c, old, { createdAt: NOW - 2 * DAY });
      const e2 = await enrollment(c, kept, { createdAt: NOW - DAY });
      await merge(kept.id, old.id);
      await w.exec(
        `UPDATE conversations SET last_inbound_at = $3::timestamptz
        WHERE id IN ($1::uuid, $2::uuid)`,
        [old.conversation, kept.conversation, iso(NOW - 2 * DAY)],
      );
      await w.exec(
        `UPDATE campaign_recipients SET queued_at = $3::timestamptz
        WHERE id IN ($1::uuid, $2::uuid)`,
        [e1.firstId, e2.firstId, iso(NOW - 8 * DAY)],
      );

      for (const row of oldFirst ? [e1, e2] : [e2, e1]) await processPath(path, row);

      expect((await states(e1)).enrollment).toEqual({ status: 'stopped', reason: 'merged' });
      expect((await states(e1)).recipients[1]).toMatchObject({
        status: 'skipped',
        reason: 'merged',
        message: null,
      });
      expect((await states(e1)).messages).toEqual([]);
      expect((await states(e2)).enrollment).toEqual({ status: 'active', reason: null });
      expect((await states(e2)).recipients[1]).toMatchObject({ status: 'queued' });
      expect((await states(e2)).recipients[1]?.message).not.toBeNull();
      expect((await states(e2)).messages).toHaveLength(1);
    }
  },
);

it.each(['feed', 'send'] as const)(
  'stops a younger merged-away enrollment despite the kept profile completing that step at %s',
  async (path) => {
    const c = await campaign();
    const kept = await customer();
    const merged = await customer();
    const older = await enrollment(c, kept, { createdAt: NOW - 2 * DAY });
    const younger = await enrollment(c, merged, { createdAt: NOW - DAY });
    await w.exec(
      `UPDATE campaign_enrollments SET status = 'completed', ended_at = $2::timestamptz
       WHERE id = $1::uuid`,
      [older.id, iso(NOW - 1)],
    );
    await w.exec(
      `UPDATE campaign_recipients SET status = 'sent', queued_at = $2::timestamptz,
         message_id = $3::uuid, message_sent_at = $2::timestamptz, decided_at = $2::timestamptz
       WHERE id = $1::uuid`,
      [older.nextId, iso(NOW - 60_000), uuidv7()],
    );
    await merge(kept.id, merged.id);

    await processPath(path, younger);

    expect((await states(older)).enrollment).toEqual({ status: 'completed', reason: null });
    expect((await states(older)).recipients[1]).toMatchObject({ status: 'sent' });
    expect((await states(younger)).enrollment).toEqual({ status: 'stopped', reason: 'merged' });
    expect((await states(younger)).recipients[1]).toMatchObject({
      status: 'skipped',
      reason: 'merged',
      message: null,
    });
    expect(
      await w.rows<{ count: number }>(sql`SELECT count(*)::int AS count FROM campaign_recipients
        WHERE campaign_id = ${c}::uuid AND step_no = 2 AND status = 'sent'`),
    ).toEqual([{ count: 1 }]);
    expect((await states(younger)).messages).toEqual([]);
  },
);

it.each(
  (
    [
      ['sent', 'sent', null, true, 60_000, true],
      ['queued with a message', 'queued', null, true, 60_000, true],
      ['ambiguous failure', 'failed', 'unknown', true, 60_000, true],
      ['expired with a message', 'skipped', 'send_expired', true, 60_000, true],
      ['queued without a message', 'queued', null, false, 60_000, false],
      ['definitely unsent failure', 'failed', 'not_connected', true, 60_000, false],
      ['expired without a message', 'skipped', 'send_expired', false, 60_000, false],
      ['sent at the seven-day boundary', 'sent', null, true, 7 * DAY, true],
      ['queued just outside seven days', 'sent', null, true, 7 * DAY + 1, false],
    ] as const
  ).flatMap(([name, status, reason, hasMessage, age, reached]) =>
    (['feed', 'send'] as const).map(
      (path) => [name, path, status, reason, hasMessage, age, reached] as const,
    ),
  ),
)(
  'handles %s on another merged profile at %s without stopping the kept enrollment',
  async (_name, path, status, reason, hasMessage, age, reached) => {
    const c = await campaign();
    const kept = await customer();
    const merged = await customer();
    const mergedRow = await enrollment(c, merged);
    const keptRow = await enrollment(c, kept);
    await w.exec(
      `UPDATE campaign_recipients SET status = $2, reason_code = $3,
         queued_at = $4::timestamptz, message_id = $5::uuid, message_sent_at = $6::timestamptz,
         decided_at = CASE WHEN $2 = 'queued' THEN NULL ELSE $7::timestamptz END
       WHERE id = $1::uuid`,
      [
        mergedRow.firstId,
        status,
        reason,
        iso(NOW - age),
        hasMessage ? mergedRow.sentMessageId : null,
        hasMessage ? iso(NOW - 60_000) : null,
        iso(NOW - 60_000),
      ],
    );
    await w.exec(`UPDATE campaign_enrollments SET current_step = 1 WHERE id = $1::uuid`, [
      keptRow.id,
    ]);
    await w.exec(
      `UPDATE campaign_recipients
       SET status = 'pending', queued_at = NULL, message_id = NULL, message_sent_at = NULL,
           decided_at = NULL
       WHERE id = $1::uuid`,
      [keptRow.firstId],
    );
    await merge(kept.id, merged.id);
    await w.exec(
      `UPDATE conversations SET last_inbound_at = CASE WHEN id = $1::uuid
         THEN $3::timestamptz ELSE $4::timestamptz END
       WHERE id IN ($1::uuid, $2::uuid)`,
      [kept.conversation, merged.conversation, iso(NOW - 2 * DAY), iso(NOW - 3 * DAY)],
    );

    const result = await processPath(path, { ...keptRow, nextId: keptRow.firstId });
    if (reached) expect(result).toEqual(path === 'feed' ? 'skipped' : { kind: 'dropped' });
    else
      expect(result).toEqual({
        kind: 'send',
        messageId: expect.any(String),
        sentAt: expect.any(String),
      });

    const snapshot = await states(keptRow);
    expect(snapshot.enrollment).toEqual({ status: 'active', reason: null });
    expect(snapshot.recipients).toEqual([
      expect.objectContaining({
        id: keptRow.firstId,
        status: reached ? 'skipped' : 'queued',
        reason: reached ? 'merged' : null,
        message: reached ? null : expect.any(String),
      }),
      expect.objectContaining({ id: keptRow.nextId, status: 'pending', reason: null }),
    ]);
    expect(snapshot.messages).toHaveLength(reached ? 0 : 1);
    expect((await states(mergedRow)).recipients[0]).toMatchObject({ status, reason });
  },
);

it.each(['feed', 'send'] as const)(
  'observes opt-out on another merged profile at %s',
  async (path) => {
    const c = await campaign();
    const kept = await customer();
    const merged = await customer();
    const row = await enrollment(c, kept);
    await optOut(merged);
    await merge(kept.id, merged.id);
    await assertStop(path, row, 'opted_out');
  },
);

it('ignores inactive lineage enrollments and preserves an already-recorded stop reason', async () => {
  const c = await campaign();
  const kept = await customer();
  const merged = await customer();
  const excluded = await customer();
  await enrollment(c, merged, {
    createdAt: NOW - 3 * DAY,
    status: 'stopped',
    stopReason: 'merged',
  });
  await enrollment(c, excluded, { createdAt: NOW - 2 * DAY, status: 'excluded' });
  const active = await enrollment(c, kept, { createdAt: NOW - DAY });
  await merge(kept.id, merged.id);
  await merge(kept.id, excluded.id);
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`SELECT id FROM customers WHERE id = ${kept.id}::uuid FOR NO KEY UPDATE`);
    await tx.execute(
      sql`SELECT id FROM campaign_enrollments WHERE id = ${active.id}::uuid FOR UPDATE`,
    );
    expect(
      await evaluateEnrollmentStop(tx, {
        campaignId: c,
        enrollmentId: active.id,
        customerId: kept.id,
        now: NOW,
      }),
    ).toBeNull();
  });

  for (const path of ['feed', 'send'] as const) {
    const stopped = await enrollment(c, await customer(), {
      status: 'stopped',
      stopReason: 'appointment_reverted',
    });
    await optOut(stopped.person);
    if (path === 'feed')
      await withTenant(w.tenant, (tx) =>
        feedStepOne(tx, {
          campaignId: c,
          recipientId: stopped.nextId,
          rules: RULES,
          now: NOW,
        }),
      );
    else {
      await w.exec(
        `UPDATE campaign_recipients SET status = 'queued', queued_at = $2::timestamptz
        WHERE id = $1::uuid`,
        [stopped.nextId, iso(NOW)],
      );
      await withTenant(w.tenant, (tx) =>
        prepareCampaignSend(tx, {
          recipientId: stopped.nextId,
          accountId: w.accA,
          now: NOW,
          checkOnly: true,
        }),
      );
    }
    expect((await states(stopped)).enrollment).toEqual({
      status: 'stopped',
      reason: 'appointment_reverted',
    });
  }
});

it.each([
  ['opt-out precedes reply', true, true, 'opted_out'],
  ['reply precedes booking', false, true, 'replied'],
] as const)('%s', async (_name, opted, replied, reason) => {
  for (const path of ['feed', 'send'] as const) {
    const c = await campaign();
    const person = await customer();
    const row = await enrollment(c, person);
    if (opted) await optOut(person);
    if (replied) await inbound(person, NOW + 1);
    await appointment(person, { campaignId: c });
    await assertStop(path, row, reason);
  }
});

it('a queued recipient rechecks a reply before message creation', async () => {
  const c = await campaign();
  const person = await customer();
  const row = await enrollment(c, person);
  await w.exec(
    `UPDATE campaign_recipients SET status = 'queued', queued_at = $2::timestamptz WHERE id = $1`,
    [row.nextId, iso(NOW)],
  );
  await inbound(person, NOW + 1);
  expect(
    await withTenant(w.tenant, (tx) =>
      prepareCampaignSend(tx, {
        recipientId: row.nextId,
        accountId: w.accA,
        now: NOW,
        checkOnly: true,
      }),
    ),
  ).toEqual({ kind: 'dropped' });
  const snapshot = await states(row);
  expect(snapshot.enrollment).toEqual({ status: 'stopped', reason: 'replied' });
  expect(snapshot.recipients[1]).toMatchObject({ status: 'skipped', reason: 'replied' });
  expect(snapshot.messages).toEqual([]);
});

it('drops a queued retry when another merged profile already sent that campaign step', async () => {
  const c = await campaign();
  const person = await customer();
  const row = await enrollment(c, person, { createdAt: NOW - 2 * DAY });
  const child = await customer();
  const childRow = await enrollment(c, child, { createdAt: NOW - DAY });
  await w.exec(
    `UPDATE campaign_recipients SET status = 'sent', queued_at = $2::timestamptz,
       message_id = $3::uuid, message_sent_at = $2::timestamptz, decided_at = $2::timestamptz
     WHERE id = $1::uuid`,
    [childRow.nextId, iso(NOW - 60_000), uuidv7()],
  );
  await merge(person.id, child.id);
  const message = await withTenant(w.tenant, async (tx) => {
    const queued = await queueCampaignMessage(tx, {
      tenantId: w.tenant,
      conversationId: person.conversation,
      accountId: person.account,
      externalMessageId: uuidv7(),
      text: 'Existing campaign retry',
    });
    await tx.execute(sql`UPDATE campaign_recipients
      SET status = 'queued', queued_at = ${iso(NOW)}::timestamptz,
          message_id = ${queued.id}::uuid, message_sent_at = ${queued.sentAt}::timestamptz
      WHERE id = ${row.nextId}::uuid`);
    return queued;
  });

  expect(
    await withTenant(w.tenant, (tx) =>
      prepareCampaignSend(tx, {
        recipientId: row.nextId,
        accountId: person.account,
        now: NOW,
        retryOf: message.id,
      }),
    ),
  ).toEqual({ kind: 'dropped' });
  expect((await states(row)).enrollment).toEqual({ status: 'active', reason: null });
  expect((await states(row)).recipients[1]).toMatchObject({
    status: 'skipped',
    reason: 'merged',
    message: message.id,
  });
  expect((await states(row)).messages).toHaveLength(1);
});

it('does not treat the recipient itself as a merged-lineage duplicate on retry', async () => {
  const c = await campaign();
  const person = await customer();
  const row = await enrollment(c, person);
  const message = await withTenant(w.tenant, async (tx) => {
    const queued = await queueCampaignMessage(tx, {
      tenantId: w.tenant,
      conversationId: person.conversation,
      accountId: person.account,
      externalMessageId: uuidv7(),
      text: 'Existing campaign retry',
    });
    await tx.execute(sql`UPDATE campaign_recipients
      SET status = 'queued', queued_at = ${iso(NOW)}::timestamptz,
          message_id = ${queued.id}::uuid, message_sent_at = ${queued.sentAt}::timestamptz
      WHERE id = ${row.nextId}::uuid`);
    return queued;
  });

  expect(
    await withTenant(w.tenant, (tx) =>
      prepareCampaignSend(tx, {
        recipientId: row.nextId,
        accountId: person.account,
        now: NOW,
        retryOf: message.id,
      }),
    ),
  ).toEqual({ kind: 'ready', friend: false });
  expect((await states(row)).recipients[1]).toMatchObject({
    status: 'queued',
    reason: null,
    message: message.id,
  });
});

it('serializes feed, send and reply attribution for the same enrollment across 20 races', async () => {
  for (let i = 0; i < 20; i += 1) {
    const c = await campaign();
    const person = await customer();
    const row = await enrollment(c, person);
    const messageId = await inbound(person, NOW + 1);
    const feed = withTenant(w.tenant, (tx) =>
      feedStepOne(tx, {
        campaignId: c,
        recipientId: row.nextId,
        rules: RULES,
        now: NOW + 2,
      }),
    );
    const send = (async () => {
      await w.exec(
        `UPDATE campaign_recipients SET status = 'queued', queued_at = $2::timestamptz
        WHERE id = $1::uuid AND status = 'pending'`,
        [row.nextId, iso(NOW)],
      );
      return withTenant(w.tenant, (tx) =>
        prepareCampaignSend(tx, {
          recipientId: row.nextId,
          accountId: w.accA,
          now: NOW + 2,
          checkOnly: true,
        }),
      );
    })();
    const attribution = replySubscription.handle({
      eventId: uuidv7(),
      tenantId: w.tenant,
      data: {
        conversationId: person.conversation,
        messageId,
        sentAt: iso(NOW + 1),
        direction: 'inbound',
        origin: 'customer',
        contentKind: 'text',
        live: true,
      },
    });
    await Promise.all([feed, send, attribution]);
    const snapshot = await states(row);
    expect(snapshot.enrollment).toEqual({ status: 'stopped', reason: 'replied' });
    expect(
      await w.rows(sql`SELECT version FROM campaign_enrollments WHERE id = ${row.id}::uuid`),
    ).toEqual([{ version: 2 }]);
    expect(snapshot.recipients[1]).toMatchObject({ status: 'skipped', reason: 'replied' });
    expect(snapshot.messages).toEqual([]);
    expect(
      await w.rows(sql`SELECT id FROM campaign_recipients WHERE id = ${row.nextId}::uuid
      AND status = 'sent'`),
    ).toEqual([]);
  }
}, 120_000);

it.each(['optout', 'booking', 'merge'] as const)(
  '%s changes are observed lazily by the next feed/send',
  async (change) => {
    for (const path of ['feed', 'send'] as const) {
      const c = await campaign();
      const person = await customer();
      const row = await enrollment(c, person);
      if (change === 'optout') await optOut(person);
      else if (change === 'booking') await appointment(person, { campaignId: c });
      else {
        const kept = await customer();
        await merge(kept.id, person.id);
      }
      expect((await states(row)).enrollment).toEqual({ status: 'active', reason: null });
      expect((await states(row)).recipients[1]).toMatchObject({ status: 'pending', reason: null });
      if (change === 'merge') {
        await processPath(path, row);
        // Owner decision pending: use the safer option until enrollment migration is decided.
        expect((await states(row)).enrollment).toEqual({ status: 'stopped', reason: 'merged' });
        expect((await states(row)).recipients[1]).toMatchObject({
          status: 'skipped',
          reason: 'merged',
          message: null,
        });
        expect((await states(row)).messages).toEqual([]);
      } else await assertStop(path, row, change === 'optout' ? 'opted_out' : 'booked');
    }
  },
);

it('keeps tenant B data from affecting tenant A enrollment stop evaluation', async () => {
  const c = await campaign();
  const person = await customer();
  const row = await enrollment(c, person);
  const other = await customer({ tenant: w.otherTenant });
  const foreignCampaign = uuidv7();
  const foreignEnrollment = uuidv7();
  const firstRecipient = uuidv7();
  const nextRecipient = uuidv7();
  const bookingLink = uuidv7();
  const service = uuidv7();
  const appointmentId = uuidv7();
  const inboundId = uuidv7();
  await withTenant(w.otherTenant, async (tx) => {
    await tx.execute(sql`INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id,
      kind, name, status, trigger, steps, starts_at, ends_at, created_by, filter_snapshot,
      filter_version, rules_snapshot, approved_by, approved_at)
      VALUES (${foreignCampaign}, ${w.otherTenant}, ${other.branch}, ${other.account}, 'drip',
        'Tenant B stop isolation', 'running', '{"type":"new_customer"}'::jsonb,
        '[{"delayDays":0,"template":"One"},{"delayDays":0,"template":"Two"}]'::jsonb,
        ${iso(NOW - DAY)}::timestamptz, ${iso(NOW + 10 * DAY)}::timestamptz,
        ${w.actors.foreign.userId}, '{}'::jsonb, 1, ${JSON.stringify(RULES)}::jsonb,
        ${w.actors.foreign.userId}, ${iso(NOW - DAY)}::timestamptz)`);
    await tx.execute(sql`INSERT INTO campaign_enrollments (id, tenant_id, campaign_id,
      customer_id, source_key, trigger_type, anchor_at, current_step, created_at)
      VALUES (${foreignEnrollment}, ${w.otherTenant}, ${foreignCampaign}, ${other.id},
        'customer', 'new_customer', ${iso(NOW - DAY)}::timestamptz, 2, ${iso(NOW - DAY)}::timestamptz)`);
    await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
      channel_account_id, customer_id, conversation_id, status, enrollment_id, step_no,
      due_at, queued_at, decided_at, message_id, message_sent_at)
      VALUES (${firstRecipient}, ${w.otherTenant}, ${foreignCampaign}, ${other.account}, ${other.id},
        ${other.conversation}, 'sent', ${foreignEnrollment}, 1, ${iso(NOW - 60_000)}::timestamptz,
        ${iso(NOW - 60_000)}::timestamptz, ${iso(NOW - 60_000)}::timestamptz,
        ${uuidv7()}, ${iso(NOW - 60_000)}::timestamptz)`);
    await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
      channel_account_id, customer_id, conversation_id, status, enrollment_id, step_no, due_at)
      VALUES (${nextRecipient}, ${w.otherTenant}, ${foreignCampaign}, ${other.account}, ${other.id},
        ${other.conversation}, 'pending', ${foreignEnrollment}, 2, ${iso(NOW)}::timestamptz)`);
    await tx.execute(sql`INSERT INTO opt_outs (tenant_id, customer_id, status, source, changed_by, changed_at)
      VALUES (${w.otherTenant}, ${other.id}, 'opted_out', 'staff', ${w.actors.foreign.userId}, now())`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
      VALUES (${service}, ${w.otherTenant}, 'Tenant B stop service', 60)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${w.otherTenant}, ${other.branch}, ${service}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${w.otherTenant}, ${other.branch}, ${w.actors.foreign.userId}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO booking_links (id, tenant_id, customer_id, branch_id,
      conversation_id, purpose, token_digest, expires_at, created_by, campaign_id)
      VALUES (${bookingLink}, ${w.otherTenant}, ${other.id}, ${other.branch}, ${other.conversation},
        'booking', sha256(convert_to(random()::text, 'UTF8')),
        clock_timestamp() + interval '6 days', ${w.actors.foreign.userId}, ${foreignCampaign})`);
    await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      performer_user_id, starts_at, ends_at, blocked_until, status, source, booking_link_id,
      consent_text_version, consented_at, created_at)
      VALUES (${appointmentId}, ${w.otherTenant}, ${other.id}, ${other.branch}, ${service},
        ${w.actors.foreign.userId}, ${iso(NOW + DAY)}::timestamptz,
        ${iso(NOW + DAY + 3_600_000)}::timestamptz, ${iso(NOW + DAY + 3_600_000)}::timestamptz,
        'pending', 'booking_link', ${bookingLink}, 'v1', ${iso(NOW)}::timestamptz, ${iso(NOW)}::timestamptz)`);
    await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
      channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id, received_at)
      VALUES (${inboundId}, ${w.otherTenant}, ${iso(NOW + 1)}::timestamptz, ${other.conversation},
        ${other.account}, 'inbound', 'customer', 'webchat', 'text', 'reply', ${uuidv7()},
        ${iso(NOW + 1)}::timestamptz)`);
  });
  await withTenant(w.tenant, (tx) =>
    feedStepOne(tx, {
      campaignId: c,
      recipientId: row.nextId,
      rules: RULES,
      now: NOW,
    }),
  );
  expect((await states(row)).enrollment).toEqual({ status: 'active', reason: null });
});
