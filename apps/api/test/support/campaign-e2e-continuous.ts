// S7-20b: the continuous campaign sweep drives durable tick/dispatch jobs directly while the
// real send queue still ends at FakeChannel. Two clock translations: shiftSource below, and queued_at of a freshly queued recipient
// (stamped with wall time by the job) moved onto the scripted clock so the cap and stuck-queue
// checks, which compare queued_at with the scripted now, see a consistent timeline.
import type { CampaignContinuousKind, CampaignStep, CampaignTrigger } from '@spamkt/shared';
import { campaignTickSlot } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { expect } from 'vitest';
import { createCampaignDispatchHandlers } from '../../src/modules/campaign/campaign-dispatch.job.js';
import { createCampaignTickHandlers } from '../../src/modules/campaign/campaign-tick.job.js';
import type { Tx } from '../../src/platform/db/index.js';
import { withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { asOwnerTenant } from './bare-tenant-fixture.js';
import type { CampaignE2eHarness, CampaignE2eWorld } from './campaign-e2e-world.js';
import { at } from './campaign-e2e-world.js';

const DAY = 86_400_000;

class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}

type ContinuousInput = {
  kind: CampaignContinuousKind;
  trigger: CampaignTrigger;
  steps: CampaignStep[];
  endsAtDays?: number;
  segmentId?: string;
};

type QueueJob = {
  id: string;
  type: 'campaign.tick' | 'campaign.dispatch';
  data: Record<string, unknown>;
};

const iso = (ms: number) => new Date(ms).toISOString();
const harnesses = new WeakMap<CampaignE2eWorld, CampaignE2eHarness>();

export const registerHarness = (w: CampaignE2eWorld, h: CampaignE2eHarness) => {
  harnesses.set(w, h);
};

/** Creates, submits and approves one continuous campaign through the real HTTP lifecycle. */
export async function createContinuous(
  w: CampaignE2eWorld,
  input: ContinuousInput,
): Promise<{ id: string; status: string; version: number }> {
  const segmentId =
    input.trigger.type === 'segment_entry' && input.segmentId === undefined
      ? (
          await w.rows<{ id: string }>(sql`
            SELECT id::text AS id FROM segments
            WHERE branch_id = ${w.branchQ1}::uuid ORDER BY id LIMIT 1`)
        )[0]?.id
      : input.segmentId;
  if (input.trigger.type === 'segment_entry' && segmentId === undefined)
    throw new Error('S7SWEEP_SEGMENT_NOT_FOUND');
  const created = await w.call(w.creator, 'POST', '/campaigns', {
    name: `S7SWEEP-${uuidv7()}`,
    branchId: w.branchQ1,
    channelAccountId: w.account,
    kind: input.kind,
    trigger: input.trigger,
    segmentId: input.trigger.type === 'segment_entry' ? segmentId : (input.segmentId ?? null),
    steps: input.steps,
    endsAt: iso(Date.now() + (input.endsAtDays ?? 30) * DAY),
  });
  expect(created.status, created.text).toBe(201);
  const draft = JSON.parse(created.text) as { id: string; version: number };

  const submitted = await w.call(w.creator, 'POST', `/campaigns/${draft.id}/submit`, {
    version: draft.version,
  });
  expect(submitted.status, submitted.text).toBe(200);
  const pending = JSON.parse(submitted.text) as { version: number };

  const approved = await w.call(w.owner, 'POST', `/campaigns/${draft.id}/approve`, {
    version: pending.version,
  });
  expect(approved.status, approved.text).toBe(200);
  const campaign = JSON.parse(approved.text) as { id: string; status: string; version: number };
  expect(campaign.status).toBe('running');
  return campaign;
}

/** Runs all newly materialized tick/dispatch rows for a fake-clock slot, then drains FakeChannel. */
export function runSlot(
  w: CampaignE2eWorld,
  campaignId: string,
  nowMs: number,
): Promise<ReturnType<CampaignE2eHarness['commands']['slice']>>;
export async function runSlot(w: CampaignE2eWorld, campaignId: string, nowMs: number) {
  const h = harnesses.get(w);
  if (h === undefined) throw new Error('S7SWEEP_HARNESS_NOT_REGISTERED');
  await h.advanceTo(nowMs);
  const before = h.commands.length;
  const seen = new Set<string>();
  const tick = createCampaignTickHandlers({ now: () => nowMs })['campaign.tick']![1] as JobRunner;
  const dispatch = createCampaignDispatchHandlers({ now: () => nowMs })[
    'campaign.dispatch'
  ]![1] as JobRunner;

  for (;;) {
    const jobs = await w.rows<QueueJob>(sql`
      SELECT id::text AS id, payload->>'type' AS type, payload->'data' AS data
      FROM outbox_events
      WHERE event_type = 'queue.job'
        AND payload->'data'->>'campaignId' = ${campaignId}
        AND payload->>'type' IN ('campaign.tick', 'campaign.dispatch')
      ORDER BY created_at, id`);
    const next = jobs.find((job) => !seen.has(job.id));
    if (next === undefined) break;
    seen.add(next.id);
    const context = {
      tenantId: w.tenant,
      jobId: next.id,
      addedAt: nowMs,
      inTenant: <T>(fn: (tx: Tx) => Promise<T>) =>
        withTenant(w.tenant, async (tx) => {
          const result = await fn(tx);
          if ((result as unknown) === 'queued')
            await tx.execute(sql`UPDATE campaign_recipients SET queued_at = ${iso(nowMs)}::timestamptz
              WHERE campaign_id = ${campaignId}::uuid AND status = 'queued' AND message_id IS NULL
                AND queued_at < ${iso(at('00:00'))}::timestamptz`);
          return result;
        }),
      delay: async (ms: number) => {
        throw new Delayed(ms);
      },
      rateLimit: async (ms: number) => {
        throw new Error(`UNEXPECTED_RATE_LIMIT_${ms}`);
      },
    };
    try {
      await (next.type === 'campaign.tick' ? tick : dispatch).run(next.data, context);
    } catch (error) {
      if (!(error instanceof Delayed)) throw error;
    }
  }
  await h.drain();
  return h.commands.slice(before);
}

/** Translates only source-stamped enrollment and pending-recipient clocks to the fake clock. */
export async function shiftSource(
  w: CampaignE2eWorld,
  enrollmentOrCampaignId: string,
  input: { anchorAt: number },
): Promise<void> {
  const enrollmentIds = (
    await w.rows<{ id: string }>(sql`
      SELECT id::text AS id
      FROM campaign_enrollments
      WHERE id = ${enrollmentOrCampaignId}::uuid
         OR campaign_id = ${enrollmentOrCampaignId}::uuid`)
  ).map((row) => row.id);
  if (enrollmentIds.length === 0) throw new Error('S7SWEEP_SOURCE_NOT_FOUND');

  // Source events use the real wall clock; the campaign harness clock is two local days ahead.
  // Preserve each pending step's existing delay while translating anchor_at and due_at only.
  await asOwnerTenant(w.tenant, async (client) => {
    await client.query(
      `UPDATE campaign_recipients
      SET due_at = $1::timestamptz +
        (due_at - (SELECT anchor_at FROM campaign_enrollments e WHERE e.id = campaign_recipients.enrollment_id))
      WHERE enrollment_id = ANY($2::uuid[]) AND status = 'pending'`,
      [iso(input.anchorAt), enrollmentIds],
    );
    await client.query(
      `UPDATE campaign_enrollments SET anchor_at = $1::timestamptz
      WHERE id = ANY($2::uuid[])`,
      [iso(input.anchorAt), enrollmentIds],
    );
  });
}

export const texts = (h: CampaignE2eHarness) =>
  h.commands.flatMap(({ command }) =>
    command.content.type === 'text' ? [command.content.text] : [],
  );

export async function seedTick(
  w: CampaignE2eWorld,
  campaignId: string,
  nowMs = Date.now(),
  version = 1,
) {
  const { enqueueCampaignTick } =
    await import('../../src/modules/campaign/campaign-schedule.repository.js');
  await withTenant(w.tenant, (tx) =>
    enqueueCampaignTick(tx, campaignId, version, campaignTickSlot(nowMs)),
  );
}
